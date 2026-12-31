import User from "../models/user.js";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { getIO } from "../utils/socket-io.js";
import {
  REFRESH_TOKEN_TTL_MS,
  SessionStoreUnavailableError,
  saveRefreshToken,
  isRefreshTokenActive,
  rotateRefreshToken,
  revokeRefreshToken,
  revokeAllRefreshTokens,
  countActiveSessions,
} from "../utils/refreshTokenStore.js";

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
};

const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 min

const sessionStoreDown = (res) =>
  res
    .status(503)
    .json({ message: "Session service temporarily unavailable, try again" });

const setAuthCookies = (res, accessToken, refreshToken) => {
  res.cookie("accessToken", accessToken, {
    ...COOKIE_OPTIONS,
    maxAge: ACCESS_TOKEN_TTL_MS,
  });
  res.cookie("refreshToken", refreshToken, {
    ...COOKIE_OPTIONS,
    maxAge: REFRESH_TOKEN_TTL_MS, // identical to the Redis expiry
  });
};

// ------------------------------------------------------------
// SIGN UP
// ------------------------------------------------------------
export const userSignUp = async (req, res) => {
  try {
    const { full_name, email, password } = req.body;

    if (
      !full_name ||
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email ||
      !password
    ) {
      return res.status(400).json({ message: "Invalid crediancials" });
    }

    const exsistingUser = await User.findOne({ email: email });
    if (exsistingUser) {
      return res.status(400).json({ message: "User already exsist" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = new User({
      full_name: full_name,
      email: email,
      password: hashedPassword,
    });

    const accessToken = user.getAccessToken();
    const refreshToken = user.getRefreshToken();

    const newUser = await user.save();

    // Redis only - no RefreshToken collection write
    await saveRefreshToken(newUser._id, refreshToken);

    setAuthCookies(res, accessToken, refreshToken);

    newUser.password = undefined;
    res.status(201).json({ user: newUser });
  } catch (err) {
    if (err instanceof SessionStoreUnavailableError) {
      // Account exists at this point; user can simply log in again.
      return res.status(503).json({
        message:
          "Account created, but session service is unavailable. Please log in.",
      });
    }
    res.status(400).json({ message: "User Creating failed " + err.message });
  }
};

// ------------------------------------------------------------
// LOGIN
// ------------------------------------------------------------
export const userLogIn = async (req, res) => {
  try {
    const { email, password } = req.body;

    // Reject non-string input (blocks NoSQL operator injection like {"$ne":""})
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ message: "Invalid Inputs" });
    }

    const user = await User.findOne({ email: email }).select("-__v");
    if (!user) {
      return res.status(404).json({ message: "User not found !" });
    }

    const isMatch = await user.verifyPassword(password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid Inputs" });
    }

    const accessToken = user.getAccessToken();
    const refreshToken = user.getRefreshToken();

    await user.save();

    await saveRefreshToken(user._id, refreshToken);

    setAuthCookies(res, accessToken, refreshToken);

    user.password = undefined;
    user.__v = undefined;
    res.status(200).json({ user: user });
  } catch (err) {
    if (err instanceof SessionStoreUnavailableError)
      return sessionStoreDown(res);
    res.status(500).json({ message: "Internal server error" });
  }
};

// ------------------------------------------------------------
// LOGOUT (current session)
// ------------------------------------------------------------
export const userLogout = async (req, res) => {
  try {
    const incomingRefreshToken = req.cookies?.refreshToken;

    // Prefer the authenticated user; fall back to the (unverified) id inside the
    // refresh token so logout still revokes when the access token has expired.
    // Safe: we only ever delete sha256(thisExactToken) from that user's set, so
    // a forged id can't revoke anyone else's session.
    let userId = req.user?._id;
    if (!userId && incomingRefreshToken) {
      userId = jwt.decode(incomingRefreshToken)?._id;
    }

    res.clearCookie("accessToken", COOKIE_OPTIONS);
    res.clearCookie("refreshToken", COOKIE_OPTIONS);

    if (userId && incomingRefreshToken) {
      await revokeRefreshToken(userId, incomingRefreshToken);
    }

    res.json({ message: "Logout Successfull" });
  } catch (err) {
    if (err instanceof SessionStoreUnavailableError)
      return sessionStoreDown(res);
    res.status(500).json({ message: "Internal server error" });
  }
};

export const userProfile = async (req, res) => {
  try {
    const user = req.user;

    // Guard BEFORE dereferencing req.user, otherwise a missing user throws a
    // TypeError and surfaces as a 500 instead of the intended 404.
    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }

    const userId = user._id;

    const total_session = await countActiveSessions(userId);

    // Never leak sensitive fields to the client
    user.password = undefined;
    user.__v = undefined;
    user.tokenValidAfter = undefined;

    res.status(200).json({ user: user, total_sessions: total_session });
  } catch (err) {
    console.error("userProfile error:", err);
    res.status(500).json({ message: "Internal server error" });
  }
};

// ------------------------------------------------------------
// REFRESH ACCESS TOKEN (rotation, Redis only for the token itself)
// ------------------------------------------------------------
export const refreshAccessToken = async (req, res) => {
  try {
    const incomingRefreshToken = req.cookies?.refreshToken;
    if (!incomingRefreshToken) {
      return res
        .status(401)
        .json({ message: "Refresh token missing, please login again" });
    }

    let decoded;
    try {
      decoded = jwt.verify(incomingRefreshToken, process.env.JWT_SECRET);
    } catch (err) {
      console.error("JWT verify error:", err.message);
      return res
        .status(401)
        .json({ message: "Invalid or expired refresh token" });
    }

    const userId = decoded._id;
    if (!userId) {
      return res.status(401).json({ message: "Invalid token payload" });
    }

    // 1) Cheap Redis check first: revoked / replayed / already-rotated tokens
    //    are rejected here and never touch MongoDB.
    const active = await isRefreshTokenActive(userId, incomingRefreshToken);
    if (!active) {
      return res
        .status(401)
        .json({ message: "Refresh token not found or already used" });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(401).json({ message: "User not found" });
    }

    const newAccessToken = user.getAccessToken();
    const newRefreshToken = user.getRefreshToken();

    // 2) Atomic rotate (Lua): old token removed + new token added with a fresh
    //    7-day expiry in a single step. If a concurrent request already used
    //    the old token, this returns false and only one request wins.
    const rotated = await rotateRefreshToken(
      userId,
      incomingRefreshToken,
      newRefreshToken,
    );
    if (!rotated) {
      return res
        .status(401)
        .json({ message: "Refresh token not found or already used" });
    }

    setAuthCookies(res, newAccessToken, newRefreshToken);

    return res.status(200).json({ message: "Access token refreshed" });
  } catch (err) {
    if (err instanceof SessionStoreUnavailableError)
      return sessionStoreDown(res);
    console.error("Refresh error:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// ------------------------------------------------------------
// LOGOUT ALL SESSIONS
// ------------------------------------------------------------
export const logoutAllSessions = async (req, res) => {
  try {
    const userId = req.user?._id;

    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    // Revoke every refresh token (Redis), then invalidate live access tokens.
    // No longer returns 404 when there were no refresh tokens: access tokens
    // must still be invalidated in that case.
    await revokeAllRefreshTokens(userId);

    await User.findByIdAndUpdate(userId, {
      tokenValidAfter: new Date(),
    });

    res.clearCookie("accessToken", COOKIE_OPTIONS);
    res.clearCookie("refreshToken", COOKIE_OPTIONS);

    try {
      const io = getIO();
      io.to(userId.toString()).emit("force-logout");
    } catch (socketErr) {
      console.error("Socket emit failed:", socketErr.message);
    }

    return res
      .status(200)
      .json({ message: "Logout successfull from all sessions" });
  } catch (err) {
    if (err instanceof SessionStoreUnavailableError)
      return sessionStoreDown(res);
    console.error("logoutAllSessions error:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
};
