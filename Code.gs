/**
 * Code.gs
 * Application Controller & 3-Tier Hierarchical Routing
 * Multi-Store Enterprise Attendance Platform (Desktop-Optimized, Zero Emojis)
 */

const APP_CONFIG = {
  APP_NAME: "Proximity",
  DEFAULT_RADIUS_METERS: 100,
  GPS_TOLERANCE_BUFFER_METERS: 25,
  MAX_LOCK_WAIT_MS: 15000
};

/**
 * Web App Entry Point
 */
function doGet(e) {
  try {
    const template = HtmlService.createTemplateFromFile("Index");
    const bootstrap = AuthService.getSsrBootstrapState();
    template.bootstrapJson = JSON.stringify(bootstrap).replace(/</g, "\\u003c");
    return template.evaluate()
      .setTitle(APP_CONFIG.APP_NAME)
      .addMetaTag("viewport", "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  } catch (err) {
    return HtmlService.createHtmlOutput(
      "<div style='font-family:sans-serif;padding:2rem;margin:2rem;border:2px solid #DC2626;background:#FEF2F2;border-radius:8px;'>" +
      "<h2 style='color:#991B1B;'>Application Error</h2>" +
      "<p style='color:#7F1D1D;'><b>Message:</b> " + err.message + "</p>" +
      "<pre style='background:#FFF;padding:1rem;border:1px solid #E5E7EB;overflow:auto;'>" + (err.stack || err) + "</pre>" +
      "</div>"
    ).setTitle("Application Error");
  }
}

/**
 * Scriptlet helper to modularly import sub-templates
 */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * Dedicated function to seed & format sheet columns
 */
function seedSheetHeaders() {
  return Database.seedSheetHeaders();
}

/**
 * Retrieves authenticated session email.
 * Checks Session.getActiveUser() first; if blank (mobile with "Anyone" deployment),
 * falls back to clientProvidedEmail. Does NOT fall back to getEffectiveUser().
 */
function getAuthenticatedEmail(clientProvidedEmail) {
  return AuthService.resolveEmail(clientProvidedEmail);
}

/**
 * Stage-1 Fast Auth Handshake Endpoint:
 * Verifies user identity and role via Tier-2 CacheService without scanning logs or Drive.
 */
function authenticateSession(clientEmailHint) {
  return AuthService.authenticateSession(clientEmailHint);
}

/**
 * Non-blocking post-boot login timestamp recorder
 */
function recordLoginTouch(clientEmailHint) {
  return AuthService.recordLoginTouch(clientEmailHint);
}

/**
 * Proactive V8 & CacheService Keep-Warm (for 5-minute time-driven trigger)
 */
function keepWarmAndPreloadCache() {
  return Database.preloadCaches();
}

/**
 * Installs an idempotent 5-minute Keep-Warm trigger so V8 & CacheService never go cold
 */
function installKeepWarmTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(t => {
    if (t.getHandlerFunction() === "keepWarmAndPreloadCache") {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger("keepWarmAndPreloadCache")
    .timeBased()
    .everyMinutes(5)
    .create();
  return Database.preloadCaches();
}

/**
 * Removes the Keep-Warm trigger if needed
 */
function removeKeepWarmTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;
  triggers.forEach(t => {
    if (t.getHandlerFunction() === "keepWarmAndPreloadCache") {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  return { success: true, removed: removed };
}

/**
 * Single-RPC Combined Auth + Delta/Full Hydration Endpoint:
 * 1. Authenticates via zero-write micro-cache.
 * 2. If clientSyncVersion matches and !forceRefresh, returns { unchanged: true } immediately.
 * 3. Otherwise returns full role-scoped dashboard payload in the same RPC.
 */
function syncSessionAndHydrate(payloadOrEmail) {
  try {
    let clientEmailHint = payloadOrEmail;
    let options = null;
    if (payloadOrEmail && typeof payloadOrEmail === "object") {
      clientEmailHint = payloadOrEmail.email || payloadOrEmail.callerEmail;
      options = payloadOrEmail;
    }

    const authResp = AuthService.authenticateSession(clientEmailHint);
    if (!authResp || !authResp.success) {
      return authResp;
    }

    const unchangedResp = _resolveSyncFastPath(options);
    if (unchangedResp) {
      unchangedResp.role = authResp.role;
      unchangedResp.user = authResp.user;
      return unchangedResp;
    }

    const user = authResp.user;
    const serverTime = authResp.serverTime;
    const syncVersion = Database.getSyncVersion();
    return _buildRoleHydrationPayload(user, options, syncVersion, serverTime);
  } catch (err) {
    Logger.log("syncSessionAndHydrate error: " + err.message);
    return {
      success: false,
      requireEmail: true,
      message: "Server Error: " + err.message
    };
  }
}

/**
 * Shared role-scoped dashboard payload builder (eliminates duplication across sync & refresh)
 */
function _buildRoleHydrationPayload(user, options, syncVersion, serverTime) {
  const email = String(user.email || "").trim().toLowerCase();
  const todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  const sDate = (options && options.startDate) || todayStr;
  const eDate = (options && options.endDate) || todayStr;
  const sKey = (options && options.sortKey) || "TIME";
  const sOrder = (options && options.sortOrder) || "DESC";
  const fStore = (options && options.filterStoreId) || "ALL";

  if (user.role === "SUPER_ADMIN") {
    return {
      success: true,
      role: "SUPER_ADMIN",
      user: user,
      kpis: Database.getGlobalKpis(),
      stores: Database.getAllStores(true),
      dateAttendance: Database.getDateGroupedAttendanceLogs("SUPER_ADMIN", "", "", fStore, sDate, eDate, sKey, sOrder, 200),
      allUsers: Database.getAllUsers(),
      leaves: Database.getLeaveRequests("SUPER_ADMIN", "", email),
      regularisations: Database.getRegularisationRequests("SUPER_ADMIN", "", email),
      syncVersion: syncVersion,
      serverTime: serverTime
    };
  } else if (user.role === "REGIONAL_MANAGER") {
    const assignedStores = (options && options.asSuperAdmin)
      ? Database.getActiveStores(false)
      : Database.getStoresForRegionalManager(email);
    const storeIds = assignedStores.map(s => s.storeId);

    return {
      success: true,
      role: "REGIONAL_MANAGER",
      user: user,
      assignedStores: assignedStores,
      kpis: Database.getRegionalAggregatedKpis(storeIds),
      dateAttendance: Database.getDateGroupedAttendanceLogs("REGIONAL_MANAGER", storeIds, email, fStore, sDate, eDate, sKey, sOrder, 200),
      roster: Database.getScopedUsers("REGIONAL_MANAGER", storeIds, email),
      leaves: Database.getLeaveRequests("REGIONAL_MANAGER", storeIds, email),
      regularisations: Database.getRegularisationRequests("REGIONAL_MANAGER", storeIds, email),
      syncVersion: syncVersion,
      serverTime: serverTime
    };
  } else if (user.role === "STORE_ADMIN") {
    const store = Database.getStoreById(user.assignedStoreId);
    const storeId = store ? store.storeId : user.assignedStoreId;

    return {
      success: true,
      role: "STORE_ADMIN",
      user: user,
      store: store,
      kpis: Database.getStoreKpis(storeId),
      dateAttendance: Database.getDateGroupedAttendanceLogs(user.role, storeId, email, storeId, sDate, eDate, sKey, sOrder, 200),
      roster: Database.getScopedUsers(user.role, storeId, email),
      leaves: Database.getLeaveRequests("STORE_ADMIN", [storeId], email),
      regularisations: Database.getRegularisationRequests("STORE_ADMIN", [storeId], email),
      syncVersion: syncVersion,
      serverTime: serverTime
    };
  } else if (user.role === "EXEMPT") {
    return {
      success: true,
      role: "EXEMPT",
      user: user,
      exempt: true,
      syncVersion: syncVersion,
      serverTime: serverTime
    };
  } else {
    const allStores = Database.getActiveStores(false);
    const shiftAndHistory = Database.getUserShiftAndHistory(email, 30);
    const tokenInfo = Database.getUserTokenInfo(email);

    return {
      success: true,
      role: "USER",
      user: user,
      stores: allStores,
      shiftStatus: shiftAndHistory.shiftStatus,
      pairedHistory: shiftAndHistory.pairedHistory,
      tokenInfo: tokenInfo,
      leaves: Database.getLeaveRequests("USER", "", email),
      regularisations: Database.getRegularisationRequests("USER", "", email),
      syncVersion: syncVersion,
      serverTime: serverTime
    };
  }
}

/**
 * Internal helper for version-gated polling & manual cache-busting refresh
 */
function _resolveSyncFastPath(options) {
  if (options && options.forceRefresh) {
    Database.invalidateAllCaches();
    return null;
  }
  if (options && options.clientSyncVersion) {
    const currentVer = Database.getSyncVersion();
    if (String(options.clientSyncVersion) === String(currentVer)) {
      return {
        success: true,
        unchanged: true,
        syncVersion: currentVer,
        serverTime: new Date().toISOString()
      };
    }
  }
  return null;
}

/**
 * Helper: Parses raw lat,lng or Google Maps share links
 */
function parseCoordinatesOrLink(rawInput) {
  if (!rawInput) return null;
  const text = String(rawInput).trim();

  // 1. Direct Lat, Lng coordinates (e.g. "12.9698, 77.7500" or "12.9698 77.7500")
  const coordRegex = /^(-?\d{1,2}\.\d+)[,\s]+(-?\d{1,3}\.\d+)$/;
  const coordMatch = text.match(coordRegex);
  if (coordMatch) {
    return {
      latitude: parseFloat(coordMatch[1]),
      longitude: parseFloat(coordMatch[2])
    };
  }

  // 2. Google Maps URL with /@lat,lng
  const urlAtRegex = /@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/;
  const urlAtMatch = text.match(urlAtRegex);
  if (urlAtMatch) {
    return {
      latitude: parseFloat(urlAtMatch[1]),
      longitude: parseFloat(urlAtMatch[2])
    };
  }

  // 3. Google Maps query parameter (?q=lat,lng)
  const queryRegex = /[?&]q=(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/;
  const queryMatch = text.match(queryRegex);
  if (queryMatch) {
    return {
      latitude: parseFloat(queryMatch[1]),
      longitude: parseFloat(queryMatch[2])
    };
  }

  // 4. Fallback search for any pair of floating point numbers in the string
  const anyCoords = text.match(/(-?\d{1,2}\.\d{3,})[^\d-]+(-?\d{1,3}\.\d{3,})/);
  if (anyCoords) {
    return {
      latitude: parseFloat(anyCoords[1]),
      longitude: parseFloat(anyCoords[2])
    };
  }

  return null;
}

/**
 * Dedicated In-App Photo Rendering Server Endpoint:
 * Extracts Google Drive File ID, retrieves blob, and returns base64 Data URI
 * Completely eliminates broken image icons and external Drive redirects.
 */
function getSelfieBase64(fileIdOrUrl) {
  if (!fileIdOrUrl) throw new Error("No photo available.");
  const match = String(fileIdOrUrl).match(/[-\w]{25,}/);
  if (!match) throw new Error("Invalid photo ID.");
  const file = DriveApp.getFileById(match[0]);
  const blob = file.getBlob();
  const base64 = Utilities.base64Encode(blob.getBytes());
  return "data:" + blob.getContentType() + ";base64," + base64;
}

/**
 * Hybrid Identity Resolution Bootstrapper (Backward-Compatible Full Payload):
 * Uses fast AuthService + Tier-1/Tier-2 cached Database reads.
 */
function getInitialSessionData(clientEmailHint) {
  return syncSessionAndHydrate(clientEmailHint);
}

/**
 * Endpoint to explicitly verify an email against Users sheet
 */
function verifyUserEmail(email) {
  if (!email) return { success: false, message: "Email is required." };
  const cleanEmail = String(email).trim().toLowerCase();
  Database.ensureInitializedIfNeeded();
  const user = Database.findUserByEmail(cleanEmail);

  if (!user) {
    return { success: false, exists: false, message: "Email not registered in directory." };
  }
  return {
    success: true,
    exists: true,
    email: cleanEmail,
    role: user.role,
    fullName: user.fullName
  };
}

/**
 * Super Admin: Refreshes Dashboard Data (supports positional args OR options object)
 */
function getSuperAdminDashboardData(payloadOrEmail, startDate, endDate, sortKey, sortOrder, filterStoreId) {
  let callerEmail = payloadOrEmail;
  let sDate = startDate;
  let eDate = endDate;
  let sKey = sortKey;
  let sOrder = sortOrder;
  let fStore = filterStoreId;
  let options = null;

  if (payloadOrEmail && typeof payloadOrEmail === 'object') {
    callerEmail = payloadOrEmail.callerEmail;
    sDate = payloadOrEmail.startDate;
    eDate = payloadOrEmail.endDate;
    sKey = payloadOrEmail.sortKey;
    sOrder = payloadOrEmail.sortOrder;
    fStore = payloadOrEmail.filterStoreId;
    options = payloadOrEmail;
  }

  const sessionEmail = getAuthenticatedEmail(callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  const unchangedResp = _resolveSyncFastPath(options);
  if (unchangedResp) return unchangedResp;

  return _buildRoleHydrationPayload(
    caller,
    { startDate: sDate, endDate: eDate, sortKey: sKey, sortOrder: sOrder, filterStoreId: fStore },
    Database.getSyncVersion(),
    new Date().toISOString()
  );
}

/**
 * Store Admin: Refreshes Dashboard Data (supports positional args OR options object)
 */
function getStoreAdminDashboardData(payloadOrEmail, startDate, endDate, sortKey, sortOrder) {
  let callerEmail = payloadOrEmail;
  let sDate = startDate;
  let eDate = endDate;
  let sKey = sortKey;
  let sOrder = sortOrder;
  let options = null;

  if (payloadOrEmail && typeof payloadOrEmail === 'object') {
    callerEmail = payloadOrEmail.callerEmail;
    sDate = payloadOrEmail.startDate;
    eDate = payloadOrEmail.endDate;
    sKey = payloadOrEmail.sortKey;
    sOrder = payloadOrEmail.sortOrder;
    options = payloadOrEmail;
  }

  const sessionEmail = getAuthenticatedEmail(callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || (caller.role !== "STORE_ADMIN" && caller.role !== "SUPER_ADMIN")) {
    throw new Error("Store Admin access required.");
  }

  const unchangedResp = _resolveSyncFastPath(options);
  if (unchangedResp) return unchangedResp;

  return _buildRoleHydrationPayload(
    Object.assign({}, caller, { role: "STORE_ADMIN" }),
    { startDate: sDate, endDate: eDate, sortKey: sKey, sortOrder: sOrder },
    Database.getSyncVersion(),
    new Date().toISOString()
  );
}

/**
 * Regional Manager: Refreshes Dashboard Data
 */
function getRegionalManagerDashboardData(payloadOrEmail, startDate, endDate, sortKey, sortOrder, filterStoreId) {
  let callerEmail = payloadOrEmail;
  let sDate = startDate;
  let eDate = endDate;
  let sKey = sortKey;
  let sOrder = sortOrder;
  let fStore = filterStoreId;
  let options = null;

  if (payloadOrEmail && typeof payloadOrEmail === 'object') {
    callerEmail = payloadOrEmail.callerEmail;
    sDate = payloadOrEmail.startDate;
    eDate = payloadOrEmail.endDate;
    sKey = payloadOrEmail.sortKey;
    sOrder = payloadOrEmail.sortOrder;
    fStore = payloadOrEmail.filterStoreId;
    options = payloadOrEmail;
  }

  const sessionEmail = getAuthenticatedEmail(callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || (caller.role !== "REGIONAL_MANAGER" && caller.role !== "SUPER_ADMIN")) {
    throw new Error("Regional Manager access required.");
  }

  const unchangedResp = _resolveSyncFastPath(options);
  if (unchangedResp) return unchangedResp;

  return _buildRoleHydrationPayload(
    Object.assign({}, caller, { role: "REGIONAL_MANAGER" }),
    { startDate: sDate, endDate: eDate, sortKey: sKey, sortOrder: sOrder, filterStoreId: fStore, asSuperAdmin: (caller.role === "SUPER_ADMIN") },
    Database.getSyncVersion(),
    new Date().toISOString()
  );
}

/**
 * Regional Manager: Batch Roster Upload (Exclusive Roster Authority)
 */
function uploadHubRoster(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || (caller.role !== "REGIONAL_MANAGER" && caller.role !== "SUPER_ADMIN")) {
    throw new Error("Access Denied: Only assigned Regional Managers can upload the roster.");
  }

  const store = Database.getStoreById(payload.storeId);
  if (!store) throw new Error("Target Mother Hub not found.");

  // Strict RBAC: Caller must be in store.regionalManagerEmails or SUPER_ADMIN
  if (caller.role !== "SUPER_ADMIN") {
    const isAssigned = (store.regionalManagerEmails && store.regionalManagerEmails.includes(sessionEmail)) || (store.primaryAdminEmail === sessionEmail);
    if (!isAssigned) {
      throw new Error("Access Denied: You are not an assigned Regional Manager for " + store.storeName);
    }
  }

  const result = Database.batchUpsertHubRoster(store.storeId, payload.rosterRows, sessionEmail);
  const updatedRoster = Database.getScopedUsers("REGIONAL_MANAGER", [store.storeId], sessionEmail);
  
  return {
    success: true,
    count: result.count,
    storeId: store.storeId,
    storeName: store.storeName,
    roster: updatedRoster
  };
}

/**
 * Regional Manager: Add Single Staff / Manager to Mother Hub
 */
function addSingleStaffToHub(payload) {
  return uploadHubRoster({
    storeId: payload.storeId,
    rosterRows: [{
      email: payload.email,
      fullName: payload.fullName,
      employeeCode: payload.employeeCode,
      designation: payload.designation || "STAFF"
    }],
    callerEmail: payload.callerEmail
  });
}

/**
 * Regional Manager: Remove Staff / Manager from Mother Hub
 */
function removeStaffFromHub(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || (caller.role !== "REGIONAL_MANAGER" && caller.role !== "SUPER_ADMIN")) {
    throw new Error("Unauthorized.");
  }

  const store = Database.getStoreById(payload.storeId);
  if (!store) throw new Error("Store not found.");

  if (caller.role !== "SUPER_ADMIN") {
    const isAssigned = (store.regionalManagerEmails && store.regionalManagerEmails.includes(sessionEmail)) || (store.primaryAdminEmail === sessionEmail);
    if (!isAssigned) {
      throw new Error("Access Denied: You are not assigned to manage " + store.storeName);
    }
  }

  const targetUser = Database.findUserByEmail(payload.email);
  if (targetUser && targetUser.role === "SUPER_ADMIN") {
    throw new Error("Access Denied: Super Admin is the top-level authority and cannot be removed from any Mother Hub.");
  }

  Database.removeStaffFromHub(store.storeId, payload.email, sessionEmail);
  const updatedRoster = Database.getScopedUsers("REGIONAL_MANAGER", [store.storeId], sessionEmail);

  return {
    success: true,
    email: payload.email,
    roster: updatedRoster
  };
}

/**
 * Super Admin: Assign Regional Manager to Mother Hub (Many-to-Many)
 */
function assignStoreRegionalManager(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  const updatedStore = Database.addStoreRegionalManager(
    payload.storeId,
    payload.rmEmail,
    payload.rmName,
    payload.rmCode,
    sessionEmail
  );

  return {
    success: true,
    store: updatedStore,
    stores: Database.getAllStores(true),
    allUsers: Database.getAllUsers()
  };
}

/**
 * Super Admin: Remove Regional Manager from Mother Hub
 */
function removeStoreRegionalManager(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  const updatedStore = Database.removeStoreRegionalManager(
    payload.storeId,
    payload.rmEmail,
    sessionEmail
  );

  return {
    success: true,
    store: updatedStore,
    stores: Database.getAllStores(true),
    allUsers: Database.getAllUsers()
  };
}

/**
 * Super Admin: Get Regional Managers for a Mother Hub
 */
function getStoreRegionalManagers(storeId) {
  return Database.getStoreRegionalManagers(storeId);
}

/**
 * User: Ground Staff Real-Time Sync Endpoint
 */
function getUserDashboardData(payloadOrEmail) {
  let callerEmail = payloadOrEmail;
  let options = null;
  if (payloadOrEmail && typeof payloadOrEmail === 'object') {
    callerEmail = payloadOrEmail.callerEmail;
    options = payloadOrEmail;
  }

  const sessionEmail = getAuthenticatedEmail(callerEmail);
  const user = Database.findUserByEmail(sessionEmail);
  if (!user) {
    throw new Error("User access required.");
  }

  const unchangedResp = _resolveSyncFastPath(options);
  if (unchangedResp) return unchangedResp;

  return _buildRoleHydrationPayload(
    user,
    options,
    Database.getSyncVersion(),
    new Date().toISOString()
  );
}

/**
 * Ground Staff (USER): Submit Leave Request
 */
function submitLeaveRequest(payload) {
  const { user } = AuthService.requireAuthenticatedUser(payload.callerEmail, ["USER"], "Only ground staff can submit leave requests.");
  const res = Database.submitLeaveRequest(user, payload);
  return {
    success: true,
    leaveId: res.leaveId,
    daysCount: res.daysCount,
    leaves: Database.getLeaveRequests("USER", "", user.email),
    syncVersion: Database.getSyncVersion()
  };
}

/**
 * Ground Staff (USER): Cancel Pending Leave Request
 */
function cancelLeaveRequest(payload) {
  const { email } = AuthService.requireAuthenticatedUser(payload.callerEmail, ["USER"], "Unauthorized.");
  Database.cancelLeaveRequest(payload.leaveId, email);
  return {
    success: true,
    leaves: Database.getLeaveRequests("USER", "", email),
    syncVersion: Database.getSyncVersion()
  };
}

/**
 * Scoped Leave Approval (SUPER_ADMIN global; STORE_ADMIN / REGIONAL_MANAGER scoped)
 */
function reviewLeaveRequest(payload) {
  const { email, user } = AuthService.requireAuthenticatedUser(
    payload.callerEmail,
    ["SUPER_ADMIN", "REGIONAL_MANAGER", "STORE_ADMIN"],
    "Admin access required to review leave requests."
  );

  let scopedStoreIds = [];
  if (user.role === "STORE_ADMIN") {
    scopedStoreIds = [user.assignedStoreId];
  } else if (user.role === "REGIONAL_MANAGER") {
    scopedStoreIds = Database.getStoresForRegionalManager(email).map(s => s.storeId);
  }

  const res = Database.reviewLeaveRequest(payload.leaveId, payload.decision, payload.reviewNote, user, scopedStoreIds);
  return {
    success: true,
    leaveId: res.leaveId,
    status: res.status,
    leaves: Database.getLeaveRequests(user.role, scopedStoreIds, email),
    syncVersion: Database.getSyncVersion()
  };
}

/**
 * Ground Staff (USER): Raise Regularisation Issue (Consumes 1 Monthly Token on Submission)
 */
function submitRegularisationRequest(payload) {
  const { email, user } = AuthService.requireAuthenticatedUser(payload.callerEmail, ["USER"], "Only ground staff can raise regularisation issues.");
  const res = Database.submitRegularisationRequest(user, payload);
  return {
    success: true,
    regId: res.regId,
    remainingTokens: res.remainingTokens,
    cycle: res.cycle,
    tokenInfo: Database.getUserTokenInfo(email),
    regularisations: Database.getRegularisationRequests("USER", "", email),
    syncVersion: Database.getSyncVersion()
  };
}

/**
 * SUPER ADMIN ONLY: Approve or Reject Regularisation Request
 */
function reviewRegularisationRequest(payload) {
  const { email, user } = AuthService.requireAuthenticatedUser(
    payload.callerEmail,
    ["SUPER_ADMIN"],
    "Access Denied: Only Super Admin can regularise attendance requests."
  );
  const res = Database.reviewRegularisationRequest(payload.regId, payload.decision, payload.reviewNote, user);
  return {
    success: true,
    regId: res.regId,
    status: res.status,
    linkedLogId: res.linkedLogId,
    regularisations: Database.getRegularisationRequests("SUPER_ADMIN", "", email),
    syncVersion: Database.getSyncVersion()
  };
}

/**
 * SUPER ADMIN ONLY: Grant or Adjust Monthly Regularisation Tokens for a Ground User
 */
function grantUserTokens(payload) {
  AuthService.requireAuthenticatedUser(
    payload.callerEmail,
    ["SUPER_ADMIN"],
    "Super Admin access required to manage tokens."
  );
  const res = Database.grantUserTokens(payload.email, payload.balance);
  return {
    success: true,
    email: res.email,
    balance: res.balance,
    cycle: res.cycle,
    allUsers: Database.getAllUsers(),
    syncVersion: Database.getSyncVersion()
  };
}

/**
 * Dedicated API Endpoint: Filter Date-Wise Attendance with Multi-Criteria Sorting
 */
function getDateGroupedAttendance(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller) throw new Error("Unauthorized.");

  const role = caller.role;
  if (role !== "STORE_ADMIN" && role !== "SUPER_ADMIN") {
    throw new Error("Management access required.");
  }

  const storeId = (role === "STORE_ADMIN") ? caller.assignedStoreId : (payload.filterStoreId || "ALL");
  const startDate = payload.startDate ? String(payload.startDate).trim() : "";
  const endDate = payload.endDate ? String(payload.endDate).trim() : "";
  const sortKey = payload.sortKey || "TIME";
  const sortOrder = payload.sortOrder || "DESC";

  return Database.getDateGroupedAttendanceLogs(
    role,
    caller.assignedStoreId,
    caller.email,
    storeId,
    startDate,
    endDate,
    sortKey,
    sortOrder,
    250
  );
}

/**
 * Super Admin: Multi-Manager - Assign / Add Manager to Store
 */
function assignStoreManager(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  if (!payload.storeId) throw new Error("Store ID is required.");
  if (!payload.managerEmail) throw new Error("Manager Email is required.");

  Database.addStoreManager(
    payload.storeId,
    payload.managerEmail,
    payload.fullName || "",
    payload.employeeCode || "",
    !!payload.isPrimary,
    sessionEmail
  );

  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Super Admin: Multi-Manager - Remove Manager from Store
 */
function removeStoreManager(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  if (!payload.storeId) throw new Error("Store ID is required.");
  if (!payload.managerEmail) throw new Error("Manager Email is required.");

  Database.removeStoreManager(payload.storeId, payload.managerEmail, sessionEmail);
  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Super Admin: Multi-Manager - Set Designated Primary Manager
 */
function setPrimaryStoreManager(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  if (!payload.storeId) throw new Error("Store ID is required.");
  if (!payload.managerEmail) throw new Error("Manager Email is required.");

  Database.setPrimaryStoreManager(payload.storeId, payload.managerEmail);
  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Super Admin: Combined "Create Store + Assign Admin"
 */
function createStoreAndAdmin(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  if (!payload.storeName) throw new Error("Store Name is required.");

  let lat = Number(payload.latitude);
  let lng = Number(payload.longitude);

  if (isNaN(lat) || isNaN(lng) || (!lat && !lng)) {
    const parsed = parseCoordinatesOrLink(payload.locationInput);
    if (!parsed) {
      throw new Error("Invalid location. Click 'Use My Location' or paste valid coordinates / Google Maps link.");
    }
    lat = parsed.latitude;
    lng = parsed.longitude;
  }

  const radiusMeters = parseInt(payload.radiusMeters, 10) || 100;
  const adminEmail = payload.adminEmail ? payload.adminEmail.trim().toLowerCase() : "";
  const adminName = payload.adminName ? payload.adminName.trim() : "";

  // 1. Create store with sequential STR-XXX ID
  const storeId = Database.upsertStore({
    storeName: payload.storeName.trim(),
    latitude: lat,
    longitude: lng,
    radiusMeters: radiusMeters,
    primaryAdminEmail: adminEmail,
    status: "ACTIVE"
  }, sessionEmail);

  // 2. If Store Admin email provided, promote or pre-provision
  if (adminEmail) {
    let existingUser = Database.findUserByEmail(adminEmail);
    if (existingUser) {
      Database.updateUser(adminEmail, {
        role: "STORE_ADMIN",
        assignedStoreId: storeId,
        fullName: adminName || existingUser.fullName,
        status: "ACTIVE"
      });
    } else if (user.role === "EXEMPT") {
      return {
        success: true,
        role: "EXEMPT",
        user: user,
        exempt: true,
        syncVersion: syncVersion,
        serverTime: serverTime
      };
    } else {
      const empCode = "MGR-" + Math.floor(1000 + Math.random() * 9000);
      Database.insertUser({
        email: adminEmail,
        fullName: adminName || "Store Manager",
        employeeCode: empCode,
        role: "STORE_ADMIN",
        assignedStoreId: storeId,
        reportingManagerEmail: sessionEmail,
        status: "ACTIVE"
      });
    }
  }

  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Super Admin: Deactivate a store
 */
function deactivateStore(payload) {
  const storeId = typeof payload === 'string' ? payload : (payload && payload.storeId);
  const callerEmail = payload && payload.callerEmail;

  const sessionEmail = getAuthenticatedEmail(callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  Database.deactivateStore(storeId);
  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Super Admin: Change Store Admin on Existing Store
 */
function changeStoreAdmin(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  const storeId = payload.storeId;
  const targetEmail = payload.newAdminEmail ? payload.newAdminEmail.trim().toLowerCase() : "";
  const fullName = payload.fullName ? payload.fullName.trim() : "";

  if (!storeId) throw new Error("Store ID is required.");
  if (!targetEmail) throw new Error("Manager Email is required.");

  const store = Database.getStoreById(storeId);
  if (!store) throw new Error("Store not found.");

  // Update store primary admin
  Database.upsertStore({
    storeId: store.storeId,
    storeName: store.storeName,
    latitude: store.latitude,
    longitude: store.longitude,
    radiusMeters: store.radiusMeters,
    primaryAdminEmail: targetEmail,
    status: store.status
  }, sessionEmail);

  // Promote or insert user as STORE_ADMIN
  let user = Database.findUserByEmail(targetEmail);
  if (user) {
    Database.updateUser(targetEmail, {
      role: "STORE_ADMIN",
      assignedStoreId: storeId,
      fullName: fullName || user.fullName,
      status: "ACTIVE"
    });
  } else {
    const empCode = "MGR-" + Math.floor(1000 + Math.random() * 9000);
    Database.insertUser({
      email: targetEmail,
      fullName: fullName || "Store Manager",
      employeeCode: empCode,
      role: "STORE_ADMIN",
      assignedStoreId: storeId,
      reportingManagerEmail: sessionEmail,
      status: "ACTIVE"
    });
  }

  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Super Admin: Update User Profile, Role, Store or Status
 */
function updateUserRoleOrStore(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);
  if (!caller || caller.role !== "SUPER_ADMIN") {
    throw new Error("Super Admin access required.");
  }

  if (!payload.email) throw new Error("User email is required.");
  const targetEmail = payload.email.trim().toLowerCase();

  const updateFields = {};
  if (payload.role !== undefined) {
    const cleanRole = String(payload.role).trim().toUpperCase();
    if (!Database.isValidRole(cleanRole)) {
      throw new Error("Invalid role '" + payload.role + "'. Allowed roles: " + Database.VALID_ROLES.join(", "));
    }
    updateFields.role = cleanRole;
  }
  if (payload.assignedStoreId !== undefined) updateFields.assignedStoreId = payload.assignedStoreId;
  if (payload.status !== undefined) updateFields.status = payload.status;
  if (payload.fullName !== undefined) updateFields.fullName = payload.fullName;
  if (payload.regTokensBalance !== undefined && payload.regTokensBalance !== "") {
    updateFields.regTokensBalance = Math.max(0, parseInt(payload.regTokensBalance, 10) || 0);
    updateFields.regTokensCycle = Database._getCurrentMonthCycle();
  }

  Database.updateUser(targetEmail, updateFields);
  return getSuperAdminDashboardData(sessionEmail);
}

/**
 * Store Admin: Add Staff Member to their assigned Store
 */
function addStoreStaff(payload) {
  const sessionEmail = getAuthenticatedEmail(payload.callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);

  if (!caller || (caller.role !== "STORE_ADMIN" && caller.role !== "SUPER_ADMIN")) {
    throw new Error("Unauthorized.");
  }

  if (!payload.email) throw new Error("Staff email is required.");
  const targetEmail = payload.email.trim().toLowerCase();

  const existing = Database.findUserByEmail(targetEmail);
  if (existing) {
    Database.updateUser(targetEmail, {
      assignedStoreId: caller.assignedStoreId,
      reportingManagerEmail: caller.email,
      fullName: payload.fullName ? payload.fullName.trim() : existing.fullName,
      status: "ACTIVE"
    });
  } else {
    const empCode = payload.employeeCode ? payload.employeeCode.trim().toUpperCase() : ("EMP-" + Math.floor(1000 + Math.random() * 9000));
    Database.insertUser({
      email: targetEmail,
      fullName: payload.fullName ? payload.fullName.trim() : "",
      employeeCode: empCode,
      role: "USER",
      assignedStoreId: caller.assignedStoreId,
      reportingManagerEmail: caller.email,
      status: "ACTIVE"
    });
  }

  return getStoreAdminDashboardData(sessionEmail);
}

/**
 * Store Admin: Remove/Suspend Staff from their Store
 */
function removeStaffFromStore(payload) {
  const targetEmail = typeof payload === 'string' ? payload : (payload && payload.email);
  const callerEmail = payload && payload.callerEmail;

  const sessionEmail = getAuthenticatedEmail(callerEmail);
  const caller = Database.findUserByEmail(sessionEmail);

  if (!caller || (caller.role !== "STORE_ADMIN" && caller.role !== "SUPER_ADMIN")) {
    throw new Error("Unauthorized.");
  }

  if (!targetEmail) throw new Error("Target email required.");

  Database.updateUser(String(targetEmail).trim().toLowerCase(), {
    status: "INACTIVE"
  });

  return getStoreAdminDashboardData(sessionEmail);
}

/**
 * Core Verification Endpoint (Ground Staff ONLY):
 * Validates distance, saves watermarked photo in store's subfolder, records atomic log
 */
function submitAttendanceLog(payload) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(APP_CONFIG.MAX_LOCK_WAIT_MS);
  } catch (e) {
    throw new Error("Write collision prevented. Please tap submit again.");
  }

  try {
    const sessionEmail = getAuthenticatedEmail(payload.email);
    if (!sessionEmail) throw new Error("Session expired. Please refresh the page.");

    const user = Database.findUserByEmail(sessionEmail);
    if (!user) throw new Error("User profile not found.");
    if (!Database.isValidRole(user.role) || user.role === "EXEMPT") {
      throw new Error("Your account role (" + (user.role || "UNKNOWN") + ") is exempt from shift attendance.");
    }

    // Autocaptured store from client payload or user's assigned store
    const storeIdToUse = payload.storeId || user.assignedStoreId;
    const store = Database.getStoreById(storeIdToUse);

    if (!store) throw new Error("Mother Hub record not found.");
    const isStoreActive = !["INACTIVE", "FALSE", false].includes(String(store.status || "").trim().toUpperCase());
    if (!isStoreActive) throw new Error("Selected Mother Hub is currently inactive.");

    const userLat = Number(payload.userLat);
    const userLng = Number(payload.userLng);
    const accuracy = Number(payload.accuracyMeters) || 0;
    const deviceType = String(payload.deviceType || "MOBILE").toUpperCase();

    // Verify distance with server-side Haversine
    const geoResult = GeoService.verifyGeofence(
      userLat,
      userLng,
      store.latitude,
      store.longitude,
      store.radiusMeters,
      APP_CONFIG.GPS_TOLERANCE_BUFFER_METERS
    );

    if (!geoResult.isInside) {
      throw new Error("Location outside store boundary (" + Math.round(geoResult.distanceMeters) + "m away from " + store.storeName + ", limit is " + store.radiusMeters + "m).");
    }

    let verificationStatus = "VERIFIED";
    if (accuracy > 50 || (deviceType === "LAPTOP" && accuracy > 35)) {
      verificationStatus = "FLAGGED_LOW_ACCURACY";
    }

    // Save watermarked photo to Google Drive in store-specific subfolder
    const selfieRecord = DriveService.saveSelfieBlob(
      payload.base64Selfie,
      store.storeId,
      sessionEmail,
      payload.checkType,
      store.storeName
    );

    // Write to Attendance_Logs
    const logId = Database.appendAttendanceLog({
      email: sessionEmail,
      fullName: user.fullName,
      employeeCode: user.employeeCode,
      storeId: store.storeId,
      storeName: store.storeName,
      reportingManagerEmail: user.reportingManagerEmail || "",
      checkType: payload.checkType || "CHECK_IN",
      userLat: userLat,
      userLng: userLng,
      distanceMeters: geoResult.distanceMeters,
      accuracyMeters: accuracy,
      deviceType: deviceType,
      selfieDriveUrl: selfieRecord.viewUrl,
      verificationStatus: verificationStatus
    });

    const shiftAndHistory = Database.getUserShiftAndHistory(sessionEmail, 30);

    return {
      success: true,
      logId: logId,
      distanceMeters: geoResult.distanceMeters,
      verificationStatus: verificationStatus,
      checkType: payload.checkType,
      storeName: store.storeName,
      selfieUrl: selfieRecord.viewUrl,
      timestamp: new Date().toISOString(),
      shiftStatus: shiftAndHistory.shiftStatus,
      pairedHistory: shiftAndHistory.pairedHistory,
      syncVersion: Database.getSyncVersion()
    };
  } finally {
    lock.releaseLock();
  }
}
