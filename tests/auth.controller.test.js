import { jest } from "@jest/globals";

// 1. Create mock functions BEFORE importing the controller
const User = jest.fn();
User.findOne = jest.fn();
User.findById = jest.fn();
User.findByIdAndUpdate = jest.fn();

const bcrypt = { hash: jest.fn() };
const jwt = { verify: jest.fn(), decode: jest.fn() };
const getIO = jest.fn();

// Mock Redis Store Methods and Error Class
class SessionStoreUnavailableError extends Error {
  constructor(cause) {
    super("Session store unavailable");
    this.name = "SessionStoreUnavailableError";
    this.cause = cause;
  }
}

const saveRefreshToken = jest.fn();
const isRefreshTokenActive = jest.fn();
const rotateRefreshToken = jest.fn();
const revokeRefreshToken = jest.fn();
const revokeAllRefreshTokens = jest.fn();
const countActiveSessions = jest.fn();

// 2. Register mocks into Jest's ES Module cache
jest.unstable_mockModule("../models/user.js", () => ({ default: User }));
jest.unstable_mockModule("bcrypt", () => ({ default: bcrypt }));
jest.unstable_mockModule("jsonwebtoken", () => ({ default: jwt }));
jest.unstable_mockModule("../utils/socket-io.js", () => ({ getIO }));
jest.unstable_mockModule("../utils/refreshTokenStore.js", () => ({
  SessionStoreUnavailableError,
  saveRefreshToken,
  isRefreshTokenActive,
  rotateRefreshToken,
  revokeRefreshToken,
  revokeAllRefreshTokens,
  countActiveSessions,
  REFRESH_TOKEN_TTL_MS: 7 * 24 * 60 * 60 * 1000,
}));

// 3. Dynamically import the controller AFTER mocks are securely in place
const {
  userSignUp,
  userLogIn,
  userLogout,
  userProfile,
  refreshAccessToken,
  logoutAllSessions,
} = await import("../controllers/authController.js");

const ACCESS_TTL_MS = 15 * 60 * 1000;
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

describe("Auth Controller", () => {
  let req, res;

  const mockResponse = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    res.cookie = jest.fn().mockReturnValue(res);
    res.clearCookie = jest.fn().mockReturnValue(res);
    return res;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    res = mockResponse();

    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("userSignUp", () => {
    beforeEach(() => {
      req = {
        body: {
          full_name: "Test User",
          email: "test@test.com",
          password: "password123",
        },
      };
    });

    it("should return 400 if fields are missing", async () => {
      req.body.email = undefined;
      await userSignUp(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        message: "Invalid crediancials",
      });
    });

    it("should return 400 if user already exists", async () => {
      User.findOne.mockResolvedValue({ _id: "existing_id" });
      await userSignUp(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: "User already exsist" });
    });

    it("should successfully register a new user, save to Redis, set cookies, and return 201", async () => {
      User.findOne.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue("hashedPassword");

      const savedUser = { _id: "new_user_id", password: "hashedPassword" };
      const mockUserInstance = {
        _id: "new_user_id",
        getAccessToken: jest.fn().mockReturnValue("access_token"),
        getRefreshToken: jest.fn().mockReturnValue("refresh_token"),
        save: jest.fn().mockResolvedValue(savedUser),
      };
      User.mockImplementation(() => mockUserInstance);
      saveRefreshToken.mockResolvedValue();

      await userSignUp(req, res);

      expect(User.findOne).toHaveBeenCalledWith({ email: "test@test.com" });
      expect(bcrypt.hash).toHaveBeenCalledWith("password123", 10);
      expect(User).toHaveBeenCalledWith({
        full_name: "Test User",
        email: "test@test.com",
        password: "hashedPassword",
      });
      expect(mockUserInstance.save).toHaveBeenCalled();

      // Check Redis save
      expect(saveRefreshToken).toHaveBeenCalledWith(
        "new_user_id",
        "refresh_token",
      );

      expect(res.cookie).toHaveBeenNthCalledWith(
        1,
        "accessToken",
        "access_token",
        expect.objectContaining({ httpOnly: true, maxAge: ACCESS_TTL_MS }),
      );
      expect(res.cookie).toHaveBeenNthCalledWith(
        2,
        "refreshToken",
        "refresh_token",
        expect.objectContaining({ httpOnly: true, maxAge: REFRESH_TTL_MS }),
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ user: savedUser });
      expect(savedUser.password).toBeUndefined();
    });

    it("should return 503 if Redis is unavailable during signup", async () => {
      User.findOne.mockResolvedValue(null);
      bcrypt.hash.mockResolvedValue("hashedPassword");

      const mockUserInstance = {
        _id: "new_user_id",
        getAccessToken: jest.fn().mockReturnValue("access_token"),
        getRefreshToken: jest.fn().mockReturnValue("refresh_token"),
        save: jest.fn().mockResolvedValue({ _id: "new_user_id" }),
      };
      User.mockImplementation(() => mockUserInstance);
      saveRefreshToken.mockRejectedValue(new SessionStoreUnavailableError());

      await userSignUp(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message:
          "Account created, but session service is unavailable. Please log in.",
      });
    });

    it("should return 400 on other unexpected errors", async () => {
      User.findOne.mockRejectedValue(new Error("DB Error"));
      await userSignUp(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        message: "User Creating failed DB Error",
      });
    });
  });

  describe("userLogIn", () => {
    beforeEach(() => {
      req = { body: { email: "test@test.com", password: "password123" } };
    });

    it("should return 404 if user is not found", async () => {
      User.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
      });
      await userLogIn(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: "User not found !" });
    });

    it("should return 400 if password does not match", async () => {
      const mockUser = { verifyPassword: jest.fn().mockResolvedValue(false) };
      User.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });

      await userLogIn(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: "Invalid Inputs" });
    });

    it("should login successfully, save to Redis, set cookies, and return 200", async () => {
      const mockUser = {
        _id: "user123",
        password: "hashedPassword",
        __v: 3,
        verifyPassword: jest.fn().mockResolvedValue(true),
        getAccessToken: jest.fn().mockReturnValue("access_token"),
        getRefreshToken: jest.fn().mockReturnValue("refresh_token"),
        save: jest.fn().mockResolvedValue(true),
      };
      User.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      saveRefreshToken.mockResolvedValue();

      await userLogIn(req, res);

      expect(mockUser.verifyPassword).toHaveBeenCalledWith("password123");
      expect(mockUser.save).toHaveBeenCalled();
      expect(saveRefreshToken).toHaveBeenCalledWith("user123", "refresh_token");

      expect(res.cookie).toHaveBeenNthCalledWith(
        1,
        "accessToken",
        "access_token",
        expect.objectContaining({ httpOnly: true, maxAge: ACCESS_TTL_MS }),
      );
      expect(res.cookie).toHaveBeenNthCalledWith(
        2,
        "refreshToken",
        "refresh_token",
        expect.objectContaining({ httpOnly: true, maxAge: REFRESH_TTL_MS }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ user: mockUser });

      expect(mockUser.password).toBeUndefined();
      expect(mockUser.__v).toBeUndefined();
    });

    it("should return 503 when Redis lookup fails unexpectedly", async () => {
      const mockUser = {
        _id: "user123",
        verifyPassword: jest.fn().mockResolvedValue(true),
        getAccessToken: jest.fn().mockReturnValue("access_token"),
        getRefreshToken: jest.fn().mockReturnValue("refresh_token"),
        save: jest.fn().mockResolvedValue(true),
      };
      User.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(mockUser),
      });
      saveRefreshToken.mockRejectedValue(new SessionStoreUnavailableError());

      await userLogIn(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: "Session service temporarily unavailable, try again",
      });
    });
  });

  describe("userLogout", () => {
    beforeEach(() => {
      req = {
        user: { _id: "user123" },
        cookies: { refreshToken: "test_refresh_token" },
      };
    });

    it("should remove token from Redis, clear cookies, and return 200", async () => {
      revokeRefreshToken.mockResolvedValue();

      await userLogout(req, res);

      expect(revokeRefreshToken).toHaveBeenCalledWith(
        "user123",
        "test_refresh_token",
      );
      expect(res.clearCookie).toHaveBeenCalledTimes(2);
      expect(res.json).toHaveBeenCalledWith({ message: "Logout Successfull" });
    });

    it("should handle a missing refresh token gracefully and clear cookies", async () => {
      req.cookies = {};
      await userLogout(req, res);

      expect(revokeRefreshToken).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledTimes(2);
      expect(res.json).toHaveBeenCalledWith({ message: "Logout Successfull" });
    });

    it("should handle a missing user gracefully by decoding JWT and clear cookies", async () => {
      req.user = undefined;
      jwt.decode.mockReturnValue({ _id: "decodedUser123" });

      await userLogout(req, res);

      expect(revokeRefreshToken).toHaveBeenCalledWith(
        "decodedUser123",
        "test_refresh_token",
      );
      expect(res.clearCookie).toHaveBeenCalledTimes(2);
      expect(res.json).toHaveBeenCalledWith({ message: "Logout Successfull" });
    });

    it("should return 503 when removing the stored token from Redis fails", async () => {
      revokeRefreshToken.mockRejectedValue(new SessionStoreUnavailableError());

      await userLogout(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: "Session service temporarily unavailable, try again",
      });
    });
  });

  describe("userProfile", () => {
    beforeEach(() => {
      req = {
        user: {
          _id: "user123",
          name: "Test",
          password: "hashedPassword",
          __v: 2,
          tokenValidAfter: new Date(),
        },
      };
    });

    it("should return 404 when req.user is missing", async () => {
      req = {};

      await userProfile(req, res);

      expect.assertions(3);
      expect(countActiveSessions).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: "User not found." });
    });

    it("should return 500 when the session counting throws an unexpected error", async () => {
      countActiveSessions.mockRejectedValue(new Error("Some Redis Error"));

      await userProfile(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        message: "Internal server error",
      });
    });

    it("should return user and total sessions dynamically from Redis", async () => {
      countActiveSessions.mockResolvedValue(2);

      await userProfile(req, res);

      expect(countActiveSessions).toHaveBeenCalledWith("user123");
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        user: req.user,
        total_sessions: 2,
      });

      expect(req.user.password).toBeUndefined();
      expect(req.user.__v).toBeUndefined();
      expect(req.user.tokenValidAfter).toBeUndefined();
    });
  });

  describe("refreshAccessToken", () => {
    beforeEach(() => {
      req = { cookies: { refreshToken: "old_refresh_token" } };
      process.env.JWT_SECRET = "secret";
    });

    it("should return 401 if refresh token is missing", async () => {
      req.cookies = {};
      await refreshAccessToken(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: "Refresh token missing, please login again",
      });
    });

    it("should return 401 if jwt verification fails", async () => {
      jwt.verify.mockImplementation(() => {
        throw new Error("Invalid token");
      });
      await refreshAccessToken(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: "Invalid or expired refresh token",
      });
    });

    it("should return 401 if the token payload carries no user id", async () => {
      jwt.verify.mockReturnValue({ email: "test@test.com" });
      await refreshAccessToken(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: "Invalid token payload",
      });
      expect(User.findById).not.toHaveBeenCalled();
    });

    it("should return 401 if token is no longer active in Redis", async () => {
      jwt.verify.mockReturnValue({ _id: "user123" });
      isRefreshTokenActive.mockResolvedValue(false);

      await refreshAccessToken(req, res);

      expect(isRefreshTokenActive).toHaveBeenCalledWith(
        "user123",
        "old_refresh_token",
      );
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: "Refresh token not found or already used",
      });
    });

    it("should return 401 if the atomic rotation in Redis fails (replayed token)", async () => {
      jwt.verify.mockReturnValue({ _id: "user123" });
      isRefreshTokenActive.mockResolvedValue(true);
      User.findById.mockResolvedValue({
        _id: "user123",
        getAccessToken: jest.fn().mockReturnValue("new_access_token"),
        getRefreshToken: jest.fn().mockReturnValue("new_refresh_token"),
      });
      rotateRefreshToken.mockResolvedValue(false);

      await refreshAccessToken(req, res);

      expect(rotateRefreshToken).toHaveBeenCalledWith(
        "user123",
        "old_refresh_token",
        "new_refresh_token",
      );
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: "Refresh token not found or already used",
      });
    });

    it("should return 401 if the user behind the token no longer exists", async () => {
      jwt.verify.mockReturnValue({ _id: "user123" });
      isRefreshTokenActive.mockResolvedValue(true);
      User.findById.mockResolvedValue(null);

      await refreshAccessToken(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ message: "User not found" });
    });

    it("should return 503 when the Redis lookup throws", async () => {
      jwt.verify.mockReturnValue({ _id: "user123" });
      isRefreshTokenActive.mockRejectedValue(
        new SessionStoreUnavailableError(),
      );

      await refreshAccessToken(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: "Session service temporarily unavailable, try again",
      });
    });

    it("should successfully rotate tokens atomically and return 200", async () => {
      jwt.verify.mockReturnValue({ _id: "user123" });
      isRefreshTokenActive.mockResolvedValue(true);

      const mockUser = {
        _id: "user123",
        getAccessToken: jest.fn().mockReturnValue("new_access_token"),
        getRefreshToken: jest.fn().mockReturnValue("new_refresh_token"),
      };
      User.findById.mockResolvedValue(mockUser);
      rotateRefreshToken.mockResolvedValue(true);

      await refreshAccessToken(req, res);

      expect(jwt.verify).toHaveBeenCalledWith(
        "old_refresh_token",
        process.env.JWT_SECRET,
      );
      expect(rotateRefreshToken).toHaveBeenCalledWith(
        "user123",
        "old_refresh_token",
        "new_refresh_token",
      );

      expect(res.cookie).toHaveBeenNthCalledWith(
        1,
        "accessToken",
        "new_access_token",
        expect.objectContaining({ httpOnly: true, maxAge: ACCESS_TTL_MS }),
      );
      expect(res.cookie).toHaveBeenNthCalledWith(
        2,
        "refreshToken",
        "new_refresh_token",
        expect.objectContaining({ httpOnly: true, maxAge: REFRESH_TTL_MS }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: "Access token refreshed",
      });
    });
  });

  describe("logoutAllSessions", () => {
    beforeEach(() => {
      req = { user: { _id: "user123" } };
    });

    it("should return 401 if user is unauthorized", async () => {
      req.user = undefined;
      await logoutAllSessions(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("should return 503 when deleting the tokens from Redis fails", async () => {
      revokeAllRefreshTokens.mockRejectedValue(
        new SessionStoreUnavailableError(),
      );

      await logoutAllSessions(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: "Session service temporarily unavailable, try again",
      });
    });

    it("should delete tokens from Redis, invalidate token usage, emit socket, and return 200", async () => {
      revokeAllRefreshTokens.mockResolvedValue();
      User.findByIdAndUpdate.mockResolvedValue(true);

      const mockEmit = jest.fn();
      const mockTo = jest.fn().mockReturnValue({ emit: mockEmit });
      getIO.mockReturnValue({ to: mockTo });

      await logoutAllSessions(req, res);

      expect(revokeAllRefreshTokens).toHaveBeenCalledWith("user123");

      expect(User.findByIdAndUpdate).toHaveBeenCalledWith("user123", {
        tokenValidAfter: expect.any(Date),
      });
      expect(res.clearCookie).toHaveBeenCalledTimes(2);
      expect(getIO).toHaveBeenCalled();
      expect(mockTo).toHaveBeenCalledWith("user123");
      expect(mockEmit).toHaveBeenCalledWith("force-logout");
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: "Logout successfull from all sessions",
      });
    });

    it("should not fail the API if socket emission fails", async () => {
      revokeAllRefreshTokens.mockResolvedValue();
      User.findByIdAndUpdate.mockResolvedValue(true);

      getIO.mockImplementation(() => {
        throw new Error("Socket not initialized");
      });

      await logoutAllSessions(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: "Logout successfull from all sessions",
      });
    });
  });
});
