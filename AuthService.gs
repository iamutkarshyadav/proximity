/**
 * AuthService.gs
 * Dedicated Fast Identity Resolution, Session Handshake & RBAC Policy Layer
 * Zero-Write Auth Path + Micro-Keyed CacheService.getAll() Lookup
 */

const AuthService = {
  /**
   * Resolves normalized user email from GAS Session or client hint.
   * Does NOT fall back to getEffectiveUser().
   */
  resolveEmail: function(clientProvidedEmail) {
    let email = "";
    try {
      email = Session.getActiveUser().getEmail();
    } catch (e) {
      email = "";
    }

    if (!email || !String(email).trim()) {
      if (clientProvidedEmail) {
        email = String(clientProvidedEmail).trim().toLowerCase();
      }
    }

    return (email || "").trim().toLowerCase();
  },

  /**
   * Server-side bootstrap check for doGet(e):
   * - If Workspace SSO provides Session.getActiveUser().getEmail(), pre-authenticates SSR.
   * - If anonymous/mobile deployment returns blank, immediately signals client (0ms sign-in / local cache).
   */
  getSsrBootstrapState: function() {
    let ssoEmail = "";
    try {
      ssoEmail = Session.getActiveUser().getEmail();
    } catch (e) {
      ssoEmail = "";
    }

    const cleanSso = (ssoEmail || "").trim().toLowerCase();
    if (!cleanSso) {
      return { hasServerSession: false, auth: null };
    }

    const auth = this.authenticateSession(cleanSso);
    return { hasServerSession: true, auth: auth };
  },

  /**
   * Zero-Write Fast Auth Handshake:
   * Uses a single CacheService.getAll() micro-key lookup; never writes to Sheets on the critical path.
   */
  authenticateSession: function(clientEmailHint) {
    const startMs = Date.now();
    try {
      const email = this.resolveEmail(clientEmailHint);
      const serverTime = new Date().toISOString();

      if (!email) {
        return {
          success: false,
          requireEmail: true,
          message: "Please enter your workplace corporate email.",
          timingMs: Date.now() - startMs
        };
      }

      const lookup = Database.fastAuthLookup(email);
      const user = lookup.user;

      if (!user) {
        return {
          success: false,
          requireEmail: true,
          unauthorized: true,
          notRegistered: true,
          email: email,
          message: "Access Denied: '" + email + "' is not registered in the company database.",
          timingMs: Date.now() - startMs
        };
      }

      if (user.status === "INACTIVE" || user.status === "FALSE" || user.status === false) {
        return {
          success: false,
          requireEmail: true,
          unauthorized: true,
          notRegistered: true,
          email: email,
          message: "Account Inactive: '" + email + "' has been marked inactive. Please contact Super Admin.",
          timingMs: Date.now() - startMs
        };
      }

      const normalizedRole = String(user.role || "USER").trim().toUpperCase();
      if (!Database.isValidRole(normalizedRole)) {
        return {
          success: false,
          requireEmail: true,
          unauthorized: true,
          invalidRole: true,
          email: email,
          message: "Access Blocked: Role '" + user.role + "' is unrecognized or deprecated. Please contact Super Admin.",
          timingMs: Date.now() - startMs
        };
      }

      return {
        success: true,
        role: normalizedRole,
        user: user,
        syncVersion: lookup.syncVersion,
        cacheHit: !!lookup.cacheHit,
        serverTime: serverTime,
        timingMs: Date.now() - startMs
      };
    } catch (err) {
      Logger.log("AuthService.authenticateSession error: " + err.message);
      return {
        success: false,
        requireEmail: true,
        message: "Server Error: " + err.message,
        timingMs: Date.now() - startMs
      };
    }
  },

  /**
   * Non-blocking post-boot Last_Login_At recorder (debounced 15 min via CacheService)
   */
  recordLoginTouch: function(clientEmailHint) {
    try {
      const email = this.resolveEmail(clientEmailHint);
      if (!email) return { success: false };
      const lookup = Database.fastAuthLookup(email);
      if (lookup && lookup.user) {
        Database.touchLastLogin(lookup.user);
      }
      return { success: true };
    } catch (e) {
      return { success: false };
    }
  },

  /**
   * Shared RBAC assertion helper for server endpoints
   */
  requireAuthenticatedUser: function(clientProvidedEmail, allowedRoles, errorMsg) {
    const sessionEmail = this.resolveEmail(clientProvidedEmail);
    const lookup = Database.fastAuthLookup(sessionEmail);
    const user = lookup ? lookup.user : null;
    if (!user || user.status === "INACTIVE" || user.status === "FALSE" || user.status === false) {
      throw new Error(errorMsg || "Unauthorized.");
    }
    if (!Database.isValidRole(user.role) || user.role === "EXEMPT") {
      throw new Error(errorMsg || "Account role does not permit this action.");
    }
    if (Array.isArray(allowedRoles) && allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
      throw new Error(errorMsg || "Insufficient permissions.");
    }
    return { email: sessionEmail, user: user };
  }
};
