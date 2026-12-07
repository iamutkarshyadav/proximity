/**
 * Database.gs
 * Multi-Store Hierarchical Data Access Layer & Dynamic Schema Management
 * Google Sheets Enterprise Attendance Platform
 */

const Database = {
  DEFAULT_DB_NAME: "Mother_Hub_Attendance_Database",
  SCHEMA_VERSION: "2026.3",
  SHIFT_TARGET_MINUTES: 540,
  OVERTIME_THRESHOLD_MINUTES: 570,
  MAX_SHIFT_MINUTES: 1440,
  MONTHLY_REG_TOKENS: 10,
  VALID_ROLES: ["SUPER_ADMIN", "REGIONAL_MANAGER", "STORE_ADMIN", "USER", "EXEMPT"],
  CACHE_PREFIX: "PROX_V4_",
  CACHE_TTL_DIRECTORY_SEC: 360,
  CACHE_TTL_VERSION_SEC: 600,
  CACHE_TTL_LOGIN_TOUCH_SEC: 900,

  TAB_STORES: "Stores",
  TAB_HUBS_LEGACY: "Hubs",
  TAB_USERS: "Users",
  TAB_LOGS: "Attendance_Logs",
  TAB_LEAVES: "Leave_Requests",
  TAB_REGULARISATIONS: "Regularisation_Requests",

  STORES_HEADERS: [
    "Store_ID", "Store_Name", "Latitude", "Longitude", "Radius_Meters",
    "Primary_Admin_Email", "Status", "Created_By", "Created_At", "Manager_Emails",
    "Regional_Manager_Emails", "Region_Name"
  ],

  USERS_HEADERS: [
    "User_ID", "Email", "Full_Name", "Employee_Code", "Role",
    "Assigned_Store_ID", "Reporting_Manager_Email", "Status",
    "Created_At", "Last_Login_At", "Reg_Tokens_Balance", "Reg_Tokens_Cycle"
  ],

  LOGS_HEADERS: [
    "Log_ID", "Timestamp", "Email", "Full_Name", "Employee_Code",
    "Store_ID", "Store_Name", "Reporting_Manager_Email",
    "Check_Type", "User_Lat", "User_Lng", "Calculated_Distance_Meters",
    "GPS_Accuracy_Meters", "Device_Type", "Selfie_Drive_URL", "Verification_Status",
    "Session_ID", "Work_Duration_Minutes", "Shift_9H_Status"
  ],

  LEAVES_HEADERS: [
    "Leave_ID", "Timestamp", "Email", "Full_Name", "Employee_Code",
    "Store_ID", "Store_Name", "Leave_Type", "Start_Date", "End_Date",
    "Days_Count", "Reason", "Status", "Reviewed_By", "Reviewed_At", "Review_Note"
  ],

  REGULARISATIONS_HEADERS: [
    "Reg_ID", "Timestamp", "Email", "Full_Name", "Employee_Code",
    "Store_ID", "Store_Name", "Target_Date", "Issue_Type",
    "Requested_In_Time", "Requested_Out_Time", "Calculated_Duration_Minutes",
    "Tokens_Used", "Reason", "Status", "Reviewed_By", "Reviewed_At", "Review_Note", "Linked_Log_ID"
  ],

  isValidRole: function(role) {
    const norm = String(role || "").trim().toUpperCase();
    return this.VALID_ROLES.indexOf(norm) > -1;
  },

  _calcOvertimeMinutes: function(totalMinutes) {
    const mins = Number(totalMinutes) || 0;
    return (mins >= this.OVERTIME_THRESHOLD_MINUTES) ? (mins - this.SHIFT_TARGET_MINUTES) : 0;
  },

  _getCurrentMonthCycle: function() {
    return Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM");
  },

  _addDaysToDateStr: function(dateStr, days) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return String(dateStr || "");
    const parts = String(dateStr).split("-");
    const d = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10) + (Number(days) || 0), 12, 0, 0));
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    return y + "-" + (m < 10 ? "0" + m : "" + m) + "-" + (day < 10 ? "0" + day : "" + day);
  },

  DEFAULT_SUPER_ADMIN_EMAIL: "superadmin@example.com",

  /**
   * Tier-1 Per-Execution Unit-of-Work Cache (lives only for a single GAS request)
   */
  _mem: {
    ss: null,
    tabs: {},
    values: {},
    usersIndex: null,
    storesRaw: null
  },

  _resetMem: function() {
    this._mem = {
      ss: null,
      tabs: {},
      values: {},
      usersIndex: null,
      storesRaw: null
    };
  },

  _invalidateMemTab: function(tabName) {
    if (tabName) {
      delete this._mem.values[tabName];
      if (tabName === this.TAB_USERS) {
        this._mem.usersIndex = null;
      } else if (tabName === this.TAB_STORES) {
        this._mem.storesRaw = null;
      }
    } else {
      this._mem.values = {};
      this._mem.usersIndex = null;
      this._mem.storesRaw = null;
    }
  },

  _getScriptCache: function() {
    try {
      return CacheService.getScriptCache();
    } catch (e) {
      return null;
    }
  },

  _cacheGetJson: function(key) {
    const cache = this._getScriptCache();
    if (!cache) return null;
    try {
      const raw = cache.get(this.CACHE_PREFIX + key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  },

  _cachePutJson: function(key, value, ttlSec) {
    const cache = this._getScriptCache();
    if (!cache) return;
    try {
      const serialized = JSON.stringify(value);
      // Respect GAS CacheService 100KB per-key limit gracefully
      if (serialized && serialized.length < 95000) {
        cache.put(this.CACHE_PREFIX + key, serialized, ttlSec || this.CACHE_TTL_DIRECTORY_SEC);
      }
    } catch (e) {}
  },

  _cacheRemove: function(keys) {
    const cache = this._getScriptCache();
    if (!cache || !keys || !keys.length) return;
    try {
      cache.removeAll(keys.map(k => this.CACHE_PREFIX + k));
    } catch (e) {}
  },

  getSyncVersion: function() {
    const cache = this._getScriptCache();
    if (!cache) return String(Date.now());
    try {
      let ver = cache.get(this.CACHE_PREFIX + "SYNC_VERSION");
      if (!ver) {
        ver = String(Date.now());
        cache.put(this.CACHE_PREFIX + "SYNC_VERSION", ver, this.CACHE_TTL_VERSION_SEC);
      }
      return ver;
    } catch (e) {
      return String(Date.now());
    }
  },

  bumpSyncVersion: function() {
    const cache = this._getScriptCache();
    const nextVer = String(Date.now()) + "_" + Math.floor(Math.random() * 1000);
    if (cache) {
      try {
        cache.put(this.CACHE_PREFIX + "SYNC_VERSION", nextVer, this.CACHE_TTL_VERSION_SEC);
      } catch (e) {}
    }
    return nextVer;
  },

  _userCacheKey: function(emailNorm) {
    return "U_" + Utilities.base64EncodeWebSafe(emailNorm).slice(0, 48);
  },

  _getUserEpoch: function() {
    const cache = this._getScriptCache();
    if (!cache) return "1";
    try {
      let ver = cache.get(this.CACHE_PREFIX + "USER_VER");
      if (!ver) {
        ver = String(Date.now());
        cache.put(this.CACHE_PREFIX + "USER_VER", ver, this.CACHE_TTL_VERSION_SEC);
      }
      return ver;
    } catch (e) {
      return "1";
    }
  },

  _bumpUserEpoch: function() {
    const cache = this._getScriptCache();
    const nextVer = String(Date.now()) + "_" + Math.floor(Math.random() * 1000);
    if (cache) {
      try {
        cache.put(this.CACHE_PREFIX + "USER_VER", nextVer, this.CACHE_TTL_VERSION_SEC);
      } catch (e) {}
    }
    return nextVer;
  },

  _writeUserMicroKeys: function(parsedUsers, userVer) {
    const cache = this._getScriptCache();
    if (!cache || !parsedUsers || !parsedUsers.length) return;
    try {
      const ver = userVer || this._getUserEpoch();
      let batch = {};
      let count = 0;
      for (let i = 0; i < parsedUsers.length; i++) {
        const u = parsedUsers[i];
        const uEmail = String(u.email || "").trim().toLowerCase();
        if (!uEmail) continue;
        const payload = JSON.stringify({ v: ver, user: u });
        if (payload.length < 10000) {
          batch[this.CACHE_PREFIX + this._userCacheKey(uEmail)] = payload;
          count++;
        }
        if (count >= 50) {
          if (typeof cache.putAll === "function") {
            cache.putAll(batch, this.CACHE_TTL_DIRECTORY_SEC);
          }
          batch = {};
          count = 0;
        }
      }
      if (count > 0 && typeof cache.putAll === "function") {
        cache.putAll(batch, this.CACHE_TTL_DIRECTORY_SEC);
      }
    } catch (e) {}
  },

  /**
   * Single-RPC micro-keyed auth lookup:
   * Fetches SCHEMA_OK + SYNC_VERSION + USER_VER + U_<emailHash> in ONE CacheService.getAll() call.
   */
  fastAuthLookup: function(email) {
    const emailNorm = String(email || "").trim().toLowerCase();
    if (!emailNorm) return { user: null, syncVersion: this.getSyncVersion(), cacheHit: false };

    if (this._mem.usersIndex) {
      return {
        user: this._mem.usersIndex.byEmail[emailNorm] || null,
        syncVersion: this.getSyncVersion(),
        cacheHit: true
      };
    }

    const cache = this._getScriptCache();
    const kSchema = this.CACHE_PREFIX + "SCHEMA_OK";
    const kSync = this.CACHE_PREFIX + "SYNC_VERSION";
    const kUserVer = this.CACHE_PREFIX + "USER_VER";
    const kUser = this.CACHE_PREFIX + this._userCacheKey(emailNorm);

    if (cache && typeof cache.getAll === "function") {
      try {
        const hits = cache.getAll([kSchema, kSync, kUserVer, kUser]);
        if (hits && hits[kSchema] === this.SCHEMA_VERSION && hits[kUser]) {
          const parsed = JSON.parse(hits[kUser]);
          const activeVer = hits[kUserVer];
          if (parsed && parsed.user && (!activeVer || parsed.v === activeVer)) {
            return {
              user: parsed.user,
              syncVersion: hits[kSync] || this.getSyncVersion(),
              cacheHit: true
            };
          }
        }
      } catch (e) {}
    }

    // Cold path: ensure schema once, load Users, populate micro-keys
    this.ensureInitializedIfNeeded();
    const user = this.findUserByEmail(emailNorm);
    const userVer = this._getUserEpoch();
    if (user && cache) {
      try {
        const toPut = {};
        toPut[kSchema] = this.SCHEMA_VERSION;
        toPut[kUser] = JSON.stringify({ v: userVer, user: user });
        if (typeof cache.putAll === "function") {
          cache.putAll(toPut, this.CACHE_TTL_DIRECTORY_SEC);
        }
      } catch (e) {}
    }
    return {
      user: user,
      syncVersion: this.getSyncVersion(),
      cacheHit: false
    };
  },

  /**
   * Proactive cache warmer for scheduled 5-minute Keep-Warm trigger
   */
  preloadCaches: function() {
    this.ensureInitializedIfNeeded();
    this._invalidateMemTab(this.TAB_USERS);
    this._invalidateMemTab(this.TAB_STORES);
    this._cacheRemove(["USERS_PARSED", "STORES_RAW"]);

    const userVer = this._bumpUserEpoch();
    const usersIdx = this._loadUsersParsed();
    this._writeUserMicroKeys(usersIdx.all, userVer);
    this._loadStoresRaw();

    const cache = this._getScriptCache();
    if (cache) {
      try {
        cache.put(this.CACHE_PREFIX + "SCHEMA_OK", this.SCHEMA_VERSION, this.CACHE_TTL_DIRECTORY_SEC);
      } catch (e) {}
    }
    return {
      success: true,
      usersCached: usersIdx.all.length,
      storesCached: this._mem.storesRaw ? this._mem.storesRaw.length : 0
    };
  },

  invalidateAllCaches: function() {
    this._invalidateMemTab();
    this._cacheRemove(["USERS_PARSED", "STORES_RAW"]);
    this._bumpUserEpoch();
    this.bumpSyncVersion();
  },

  _invalidateUsersCache: function() {
    this._invalidateMemTab(this.TAB_USERS);
    this._cacheRemove(["USERS_PARSED"]);
    this._bumpUserEpoch();
    this.bumpSyncVersion();
  },

  _invalidateStoresCache: function() {
    this._invalidateMemTab(this.TAB_STORES);
    this._cacheRemove(["STORES_RAW"]);
    this.bumpSyncVersion();
  },

  _invalidateLogsCache: function() {
    this._invalidateMemTab(this.TAB_LOGS);
    this.bumpSyncVersion();
  },

  /**
   * Retrieves or auto-provisions the active Google Spreadsheet (memoized per execution)
   */
  getSpreadsheet: function() {
    if (this._mem.ss) return this._mem.ss;

    const props = PropertiesService.getScriptProperties();
    let sheetId = props.getProperty('SPREADSHEET_ID');

    // 1. Try bound spreadsheet
    try {
      const active = SpreadsheetApp.getActiveSpreadsheet();
      if (active) {
        if (!sheetId) props.setProperty('SPREADSHEET_ID', active.getId());
        this._mem.ss = active;
        return active;
      }
    } catch (e) {}

    // 2. Try configured SPREADSHEET_ID
    if (sheetId) {
      try {
        const ss = SpreadsheetApp.openById(sheetId);
        this._mem.ss = ss;
        return ss;
      } catch (e) {
        Logger.log("Configured spreadsheet inaccessible, auto-locating: " + e.message);
      }
    }

    // 3. Search for existing or create new
    try {
      const files = DriveApp.getFilesByName(this.DEFAULT_DB_NAME);
      while (files.hasNext()) {
        const file = files.next();
        if (!file.isTrashed()) {
          try {
            const ss = SpreadsheetApp.openById(file.getId());
            props.setProperty('SPREADSHEET_ID', file.getId());
            this._mem.ss = ss;
            return ss;
          } catch (openErr) {
            Logger.log("File found but open failed: " + openErr.message);
          }
        }
      }
    } catch (driveErr) {
      Logger.log("Drive search error: " + driveErr.message);
    }

    try {
      const newSs = SpreadsheetApp.create(this.DEFAULT_DB_NAME);
      props.setProperty('SPREADSHEET_ID', newSs.getId());
      this._mem.ss = newSs;
      this.ensureInitialized(newSs.getId(), true);
      return newSs;
    } catch (createErr) {
      Logger.log("Create spreadsheet error: " + createErr.message);
      throw new Error("Unable to open database. Please ensure deployment is set to 'Execute as: Me'. Details: " + createErr.message);
    }
  },

  /**
   * Self-healing tab retriever (memoized per execution)
   */
  getTab: function(tabName) {
    if (this._mem.tabs[tabName]) return this._mem.tabs[tabName];

    const ss = this.getSpreadsheet();
    let sheet = ss.getSheetByName(tabName);

    // Backward-compatibility: if looking for 'Stores' and only legacy 'Hubs' exists, rename it
    if (!sheet && tabName === this.TAB_STORES) {
      const legacySheet = ss.getSheetByName(this.TAB_HUBS_LEGACY);
      if (legacySheet) {
        legacySheet.setName(this.TAB_STORES);
        sheet = legacySheet;
      }
    }

    if (!sheet) {
      this.ensureInitialized(ss.getId(), true);
      sheet = ss.getSheetByName(tabName);
    }
    if (sheet) {
      this._mem.tabs[tabName] = sheet;
    }
    return sheet;
  },

  /**
   * Tier-1 memoized full-tab value reader
   */
  _getRawValues: function(tabName) {
    if (this._mem.values[tabName]) return this._mem.values[tabName];
    const sheet = this.getTab(tabName);
    const data = sheet.getDataRange().getValues();
    this._mem.values[tabName] = data;
    return data;
  },

  /**
   * Fast runtime schema guard: returns immediately (< 2ms) once provisioned
   */
  ensureInitializedIfNeeded: function() {
    const cache = this._getScriptCache();
    if (cache) {
      try {
        if (cache.get(this.CACHE_PREFIX + "SCHEMA_OK") === this.SCHEMA_VERSION) {
          return { success: true, cached: true };
        }
      } catch (e) {}
    }

    const props = PropertiesService.getScriptProperties();
    const ver = props.getProperty('SCHEMA_VERSION');
    const sheetId = props.getProperty('SPREADSHEET_ID');
    if (ver === this.SCHEMA_VERSION && sheetId) {
      if (cache) {
        try {
          cache.put(this.CACHE_PREFIX + "SCHEMA_OK", this.SCHEMA_VERSION, this.CACHE_TTL_DIRECTORY_SEC);
        } catch (e) {}
      }
      return { success: true, cached: true };
    }
    return this.ensureInitialized(sheetId || null, true);
  },

  /**
   * Dynamic, Self-Healing Database Seeding & Schema Sync
   * 100% idempotent and non-destructive.
   * Skips heavy formatting & autoResizeColumns when already initialized unless force=true.
   */
  ensureInitialized: function(optionalSpreadsheetId, force) {
    const props = PropertiesService.getScriptProperties();
    if (!force && !optionalSpreadsheetId) {
      const ver = props.getProperty('SCHEMA_VERSION');
      const sheetId = props.getProperty('SPREADSHEET_ID');
      if (ver === this.SCHEMA_VERSION && sheetId) {
        return { success: true, cached: true };
      }
    }

    let ss = null;
    if (optionalSpreadsheetId) {
      try {
        ss = SpreadsheetApp.openById(optionalSpreadsheetId);
        this._mem.ss = ss;
      } catch (e) {
        ss = this.getSpreadsheet();
      }
    } else {
      ss = this.getSpreadsheet();
    }

    if (!ss) throw new Error("Could not access or initialize database spreadsheet.");
    if (!props.getProperty('SPREADSHEET_ID')) {
      props.setProperty('SPREADSHEET_ID', ss.getId());
    }

    // 1. Stores Tab (Migrate from Hubs if present)
    let storesSheet = ss.getSheetByName(this.TAB_STORES);
    if (!storesSheet) {
      const legacyHubs = ss.getSheetByName(this.TAB_HUBS_LEGACY);
      if (legacyHubs) {
        legacyHubs.setName(this.TAB_STORES);
        storesSheet = legacyHubs;
      } else {
        storesSheet = ss.insertSheet(this.TAB_STORES);
      }
    }
    this._syncHeadersAndFormat(storesSheet, this.STORES_HEADERS);

    // Seed 1 default starter store ONLY when Stores table is completely empty
    if (storesSheet.getLastRow() <= 1) {
      const now = new Date().toISOString();
      const defaultStore = [
        "STR-001",
        "Headquarters",
        12.9352,
        77.6245,
        100,
        this.DEFAULT_SUPER_ADMIN_EMAIL,
        "ACTIVE",
        "SYSTEM",
        now
      ];
      storesSheet.appendRow(defaultStore);
    } else {
      // Auto-backfill any empty or boolean TRUE status cells from legacy sheets
      const storeData = storesSheet.getDataRange().getValues();
      for (let sIdx = 1; sIdx < storeData.length; sIdx++) {
        const rawStatus = storeData[sIdx][6];
        const statusStr = String(rawStatus !== undefined && rawStatus !== null ? rawStatus : "").trim().toUpperCase();
        if (!statusStr || statusStr === "TRUE" || rawStatus === true) {
          storesSheet.getRange(sIdx + 1, 7).setValue("ACTIVE");
        }
      }
    }

    // 2. Users Tab
    let usersSheet = ss.getSheetByName(this.TAB_USERS);
    if (!usersSheet) {
      usersSheet = ss.insertSheet(this.TAB_USERS);
    }
    this._syncHeadersAndFormat(usersSheet, this.USERS_HEADERS);
    this._seedSuperAdmin(usersSheet);

    // Backfill monthly 10-token balance for ground staff (USER) if blank
    const currentCycle = this._getCurrentMonthCycle();
    const userData = usersSheet.getDataRange().getValues();
    for (let uIdx = 1; uIdx < userData.length; uIdx++) {
      const uRole = String(userData[uIdx][4] || "").trim().toUpperCase() || "USER";
      const bal = userData[uIdx][10];
      const cyc = String(userData[uIdx][11] || "").trim();
      if (uRole === "USER" && (bal === "" || bal === null || bal === undefined || !cyc)) {
        usersSheet.getRange(uIdx + 1, 11).setValue(this.MONTHLY_REG_TOKENS);
        usersSheet.getRange(uIdx + 1, 12).setValue(currentCycle);
      }
    }

    // 3. Attendance Logs Tab
    let logsSheet = ss.getSheetByName(this.TAB_LOGS);
    if (!logsSheet) {
      logsSheet = ss.insertSheet(this.TAB_LOGS);
    }
    this._syncHeadersAndFormat(logsSheet, this.LOGS_HEADERS);

    // 4. Leave Requests Tab
    let leavesSheet = ss.getSheetByName(this.TAB_LEAVES);
    if (!leavesSheet) {
      leavesSheet = ss.insertSheet(this.TAB_LEAVES);
    }
    this._syncHeadersAndFormat(leavesSheet, this.LEAVES_HEADERS);

    // 5. Regularisation Requests Tab
    let regsSheet = ss.getSheetByName(this.TAB_REGULARISATIONS);
    if (!regsSheet) {
      regsSheet = ss.insertSheet(this.TAB_REGULARISATIONS);
    }
    this._syncHeadersAndFormat(regsSheet, this.REGULARISATIONS_HEADERS);

    // Clean up empty default "Sheet1" if present
    const defaultSheet = ss.getSheetByName("Sheet1");
    if (defaultSheet && ss.getSheets().length > 1) {
      try { ss.deleteSheet(defaultSheet); } catch (e) {}
    }

    // Auto-resize columns only during explicit/first-time initialization
    [storesSheet, usersSheet, logsSheet, leavesSheet, regsSheet].forEach(sheet => {
      try {
        const lastCol = sheet.getLastColumn();
        if (lastCol > 0) sheet.autoResizeColumns(1, lastCol);
      } catch (e) {}
    });

    props.setProperty('SCHEMA_VERSION', this.SCHEMA_VERSION);
    this._mem.tabs[this.TAB_STORES] = storesSheet;
    this._mem.tabs[this.TAB_USERS] = usersSheet;
    this._mem.tabs[this.TAB_LOGS] = logsSheet;
    this._mem.tabs[this.TAB_LEAVES] = leavesSheet;
    this._mem.tabs[this.TAB_REGULARISATIONS] = regsSheet;
    this.invalidateAllCaches();

    return {
      success: true,
      spreadsheetUrl: ss.getUrl(),
      sheets: [this.TAB_STORES, this.TAB_USERS, this.TAB_LOGS, this.TAB_LEAVES, this.TAB_REGULARISATIONS]
    };
  },

  /**
   * Alias for backward compatibility (forces full header/format sync)
   */
  seedSheetHeaders: function(optionalSpreadsheetId) {
    return this.ensureInitialized(optionalSpreadsheetId, true);
  },

  init: function() {
    return this.ensureInitialized(null, true);
  },

  /**
   * Non-destructive header synchronization:
   * Appends any newly introduced schema columns to Row 1 without altering existing data.
   */
  _syncHeadersAndFormat: function(sheet, schemaHeaders) {
    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();

    if (lastRow === 0 || lastCol === 0) {
      sheet.appendRow(schemaHeaders);
    } else {
      const existingHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
      const missingHeaders = [];
      schemaHeaders.forEach(sh => {
        if (!existingHeaders.includes(sh)) {
          missingHeaders.push(sh);
        }
      });

      if (missingHeaders.length > 0) {
        sheet.getRange(1, lastCol + 1, 1, missingHeaders.length).setValues([missingHeaders]);
      }
    }

    const updatedLastCol = sheet.getLastColumn();
    if (updatedLastCol > 0) {
      const headerRange = sheet.getRange(1, 1, 1, updatedLastCol);
      headerRange.setFontWeight("bold")
        .setFontColor("#FFFFFF")
        .setBackground("#18181B")
        .setFontFamily("Plus Jakarta Sans")
        .setFontSize(10)
        .setHorizontalAlignment("center");
      sheet.setFrozenRows(1);
    }
  },

  /**
   * Seeds exactly ONE Super Admin with an example email ID when sheet is seeded
   */
  _seedSuperAdmin: function(usersSheet) {
    const data = usersSheet.getDataRange().getValues();
    let hasSuperAdmin = false;

    for (let i = 1; i < data.length; i++) {
      if (String(data[i][4]).trim().toUpperCase() === "SUPER_ADMIN") {
        hasSuperAdmin = true;
        break;
      }
    }

    // Only create 1 default Super Admin with example email if no Super Admin exists
    if (!hasSuperAdmin) {
      const now = new Date().toISOString();
      usersSheet.appendRow([
        "USR-001",
        this.DEFAULT_SUPER_ADMIN_EMAIL,
        "Super Admin",
        "EMP-001",
        "SUPER_ADMIN",
        "STR-001",
        "",
        "ACTIVE",
        now,
        now
      ]);
    }
  },

  /**
   * Loads & caches parsed user records (Tier 1 + Tier 2 CacheService)
   */
  _loadUsersParsed: function() {
    if (this._mem.usersIndex) return this._mem.usersIndex;

    let parsedUsers = this._cacheGetJson("USERS_PARSED");
    if (!parsedUsers) {
      const data = this._getRawValues(this.TAB_USERS);
      parsedUsers = [];
      for (let i = 1; i < data.length; i++) {
        const row = data[i];
        const rawEmail = String(row[1] || "").trim();
        if (!row[0] && !rawEmail) continue;
        const rawRole = String(row[4] || "").trim().toUpperCase();
        const normalizedRole = rawRole || "USER";
        const rawBal = row[10];
        const rawCycle = String(row[11] || "").trim();
        const currentCycle = this._getCurrentMonthCycle();
        let effectiveBal = 0;
        let effectiveCycle = rawCycle || currentCycle;
        if (normalizedRole === "USER") {
          if (rawCycle !== currentCycle || rawBal === "" || rawBal === null || rawBal === undefined) {
            effectiveBal = this.MONTHLY_REG_TOKENS;
            effectiveCycle = currentCycle;
          } else {
            effectiveBal = Math.max(0, Number(rawBal) || 0);
          }
        }
        parsedUsers.push({
          rowIndex: i + 1,
          userId: row[0],
          email: row[1],
          fullName: row[2],
          employeeCode: row[3],
          role: normalizedRole,
          isValidRole: this.isValidRole(normalizedRole),
          assignedStoreId: row[5] || "",
          reportingManagerEmail: row[6] || "",
          status: row[7] || "ACTIVE",
          createdAt: row[8],
          lastLoginAt: row[9],
          regTokensBalance: effectiveBal,
          regTokensCycle: effectiveCycle,
          rawTokensCycle: rawCycle
        });
      }
      this._cachePutJson("USERS_PARSED", parsedUsers, this.CACHE_TTL_DIRECTORY_SEC);
      this._writeUserMicroKeys(parsedUsers, this._getUserEpoch());
    }

    const list = [];
    const byEmail = {};
    const byStoreManagers = {};

    for (let i = 0; i < parsedUsers.length; i++) {
      const u = parsedUsers[i];
      const uEmail = String(u.email || "").trim().toLowerCase();
      if (uEmail) {
        byEmail[uEmail] = u;
      }
      if (u.userId) {
        list.push(u);
      }

      const uRole = String(u.role || "").trim().toUpperCase();
      const uStore = String(u.assignedStoreId || "").trim().toUpperCase();
      if ((uRole === "STORE_ADMIN" || uRole === "SUPER_ADMIN") && uStore && u.status === "ACTIVE") {
        if (!byStoreManagers[uStore]) byStoreManagers[uStore] = [];
        byStoreManagers[uStore].push(u);
      }
    }

    this._mem.usersIndex = {
      all: parsedUsers,
      list: list,
      byEmail: byEmail,
      byStoreManagers: byStoreManagers
    };
    return this._mem.usersIndex;
  },

  /**
   * Searches for a user record by email (O(1) via indexed cache)
   */
  findUserByEmail: function(email) {
    if (!email) return null;
    const emailNorm = String(email).trim().toLowerCase();
    if (!emailNorm) return null;
    const idx = this._loadUsersParsed();
    return idx.byEmail[emailNorm] || null;
  },

  /**
   * Retrieves all users (for Super Admin Directory)
   */
  getAllUsers: function() {
    const idx = this._loadUsersParsed();
    return idx.list.slice();
  },

  /**
   * Inserts or pre-provisions a user
   */
  insertUser: function(userData) {
    const sheet = this.getTab(this.TAB_USERS);
    const userId = "USR-" + Utilities.getUuid().slice(0, 8).toUpperCase();
    const now = new Date().toISOString();

    const roleNorm = String(userData.role || "USER").trim().toUpperCase();
    const currentCycle = this._getCurrentMonthCycle();
    const initTokens = (roleNorm === "USER") ? this.MONTHLY_REG_TOKENS : 0;

    const row = [
      userId,
      userData.email.trim().toLowerCase(),
      userData.fullName ? userData.fullName.trim() : "",
      userData.employeeCode ? userData.employeeCode.trim().toUpperCase() : "",
      roleNorm,
      userData.assignedStoreId || "",
      userData.reportingManagerEmail ? userData.reportingManagerEmail.trim().toLowerCase() : "",
      userData.status || "ACTIVE",
      now,
      now,
      initTokens,
      currentCycle
    ];

    sheet.appendRow(row);
    this._invalidateUsersCache();
    return this.findUserByEmail(userData.email);
  },

  /**
   * Updates an existing user's profile, role, store, or status
   */
  updateUser: function(email, updateFields) {
    const user = this.findUserByEmail(email);
    if (!user) return null;

    const sheet = this.getTab(this.TAB_USERS);
    if (updateFields.fullName !== undefined) sheet.getRange(user.rowIndex, 3).setValue(updateFields.fullName);
    if (updateFields.employeeCode !== undefined) sheet.getRange(user.rowIndex, 4).setValue(updateFields.employeeCode);
    if (updateFields.role !== undefined) sheet.getRange(user.rowIndex, 5).setValue(updateFields.role);
    if (updateFields.assignedStoreId !== undefined) sheet.getRange(user.rowIndex, 6).setValue(updateFields.assignedStoreId);
    if (updateFields.reportingManagerEmail !== undefined) sheet.getRange(user.rowIndex, 7).setValue(updateFields.reportingManagerEmail);
    if (updateFields.status !== undefined) sheet.getRange(user.rowIndex, 8).setValue(updateFields.status);
    if (updateFields.lastLoginAt !== undefined) sheet.getRange(user.rowIndex, 10).setValue(updateFields.lastLoginAt);
    if (updateFields.regTokensBalance !== undefined) sheet.getRange(user.rowIndex, 11).setValue(Number(updateFields.regTokensBalance));
    if (updateFields.regTokensCycle !== undefined) sheet.getRange(user.rowIndex, 12).setValue(String(updateFields.regTokensCycle));
    if (updateFields.role === "USER" && user.role !== "USER" && updateFields.regTokensBalance === undefined) {
      sheet.getRange(user.rowIndex, 11).setValue(this.MONTHLY_REG_TOKENS);
      sheet.getRange(user.rowIndex, 12).setValue(this._getCurrentMonthCycle());
    }

    this._invalidateUsersCache();
    return this.findUserByEmail(email);
  },

  /**
   * Returns monthly token info for a user, resetting lazily if new month
   */
  getUserTokenInfo: function(email) {
    const user = this.findUserByEmail(email);
    const currentCycle = this._getCurrentMonthCycle();
    if (!user || user.role !== "USER") {
      return { eligible: false, balance: 0, maxTokens: this.MONTHLY_REG_TOKENS, cycle: currentCycle };
    }
    const needsPersist = (user.rawTokensCycle !== currentCycle);
    const balance = needsPersist ? this.MONTHLY_REG_TOKENS : Math.max(0, Number(user.regTokensBalance) || 0);
    if (needsPersist && user.rowIndex) {
      try {
        const sheet = this.getTab(this.TAB_USERS);
        sheet.getRange(user.rowIndex, 11).setValue(balance);
        sheet.getRange(user.rowIndex, 12).setValue(currentCycle);
        this._invalidateUsersCache();
      } catch (e) {}
    }
    return {
      eligible: true,
      balance: balance,
      maxTokens: this.MONTHLY_REG_TOKENS,
      cycle: currentCycle
    };
  },

  /**
   * Super Admin: Grants or sets a ground user's monthly regularisation token balance
   */
  grantUserTokens: function(email, newBalance) {
    const cleanEmail = String(email || "").trim().toLowerCase();
    const user = this.findUserByEmail(cleanEmail);
    if (!user) throw new Error("User not found: " + cleanEmail);
    if (user.role !== "USER") throw new Error("Tokens apply only to ground staff (USER role).");
    const bal = Math.max(0, parseInt(newBalance, 10) || 0);
    const currentCycle = this._getCurrentMonthCycle();
    const sheet = this.getTab(this.TAB_USERS);
    sheet.getRange(user.rowIndex, 11).setValue(bal);
    sheet.getRange(user.rowIndex, 12).setValue(currentCycle);
    this._invalidateUsersCache();
    return { success: true, email: cleanEmail, balance: bal, cycle: currentCycle };
  },

  /**
   * Updates user's last login timestamp (accepts email or already-resolved user object)
   */
  updateLastLogin: function(emailOrUser) {
    const user = (emailOrUser && typeof emailOrUser === "object" && emailOrUser.rowIndex)
      ? emailOrUser
      : this.findUserByEmail(emailOrUser);
    if (!user || !user.rowIndex) return;
    const sheet = this.getTab(this.TAB_USERS);
    sheet.getRange(user.rowIndex, 10).setValue(new Date().toISOString());
  },

  /**
   * Debounced Last_Login_At write: writes at most once per 15 min per user
   * so repeated page reloads/auth checks do not block on Sheet write RPCs.
   */
  touchLastLogin: function(user) {
    if (!user || !user.rowIndex || !user.email) return;
    const emailNorm = String(user.email).trim().toLowerCase();
    const touchKey = this.CACHE_PREFIX + "LTOUCH_" + Utilities.base64EncodeWebSafe(emailNorm).slice(0, 40);
    const cache = this._getScriptCache();
    if (cache) {
      try {
        if (cache.get(touchKey)) return;
        cache.put(touchKey, "1", this.CACHE_TTL_LOGIN_TOUCH_SEC);
      } catch (e) {}
    }
    try {
      const sheet = this.getTab(this.TAB_USERS);
      sheet.getRange(user.rowIndex, 10).setValue(new Date().toISOString());
    } catch (e) {}
  },

  /**
   * Loads & caches raw parsed stores (without N+1 manager lookups)
   */
  _loadStoresRaw: function() {
    if (this._mem.storesRaw) return this._mem.storesRaw;

    let storesRaw = this._cacheGetJson("STORES_RAW");
    if (!storesRaw) {
      const data = this._getRawValues(this.TAB_STORES);
      storesRaw = [];
      for (let i = 1; i < data.length; i++) {
        const row = data[i];
        if (!row[0]) continue;
        const statusRaw = row[6];
        const statusStr = String(statusRaw !== undefined && statusRaw !== null ? statusRaw : "").trim().toUpperCase();
        const isInactive = (statusStr === "INACTIVE" || statusStr === "FALSE" || statusRaw === false);
        const storeId = String(row[0]).trim();
        const primaryEmail = String(row[5] || "").trim().toLowerCase();
        const managerEmailsRaw = String(row[9] || "").trim();
        const regionalManagerEmailsRaw = String(row[10] || "").trim();
        const regionalManagerEmails = regionalManagerEmailsRaw
          ? regionalManagerEmailsRaw.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
          : [];
        const regionName = String(row[11] || "").trim();

        storesRaw.push({
          rowIndex: i + 1,
          storeId: storeId,
          storeName: String(row[1]).trim(),
          latitude: Number(row[2]),
          longitude: Number(row[3]),
          radiusMeters: Number(row[4]) || 100,
          primaryAdminEmail: primaryEmail,
          managerEmails: managerEmailsRaw,
          regionalManagerEmails: regionalManagerEmails,
          regionalManagerEmailsRaw: regionalManagerEmailsRaw,
          regionName: regionName,
          status: isInactive ? "INACTIVE" : "ACTIVE",
          createdBy: String(row[7] || ""),
          createdAt: row[8] || ""
        });
      }
      this._cachePutJson("STORES_RAW", storesRaw, this.CACHE_TTL_DIRECTORY_SEC);
    }

    this._mem.storesRaw = storesRaw;
    return storesRaw;
  },

  /**
   * O(1) in-memory manager assembly using indexed users map
   */
  _buildManagersForStore: function(storeId, primaryEmail, usersIdx) {
    if (!storeId) return [];
    const idx = usersIdx || this._loadUsersParsed();
    const cleanId = String(storeId).trim().toUpperCase();
    const cleanPrimary = primaryEmail ? String(primaryEmail).trim().toLowerCase() : "";
    const candidates = idx.byStoreManagers[cleanId] || [];

    const managers = [];
    const seenEmails = {};

    for (let i = 0; i < candidates.length; i++) {
      const u = candidates[i];
      const uEmail = String(u.email || "").trim().toLowerCase();
      seenEmails[uEmail] = true;
      managers.push({
        userId: u.userId,
        email: uEmail,
        fullName: u.fullName || uEmail,
        employeeCode: u.employeeCode || "MGR",
        role: u.role,
        isPrimary: (uEmail === cleanPrimary),
        status: u.status
      });
    }

    if (cleanPrimary && !seenEmails[cleanPrimary]) {
      const pUser = idx.byEmail[cleanPrimary] || null;
      managers.unshift({
        userId: pUser ? pUser.userId : "USR-PRIMARY",
        email: cleanPrimary,
        fullName: pUser ? pUser.fullName : "Primary Manager",
        employeeCode: pUser ? pUser.employeeCode : "MGR-001",
        role: "STORE_ADMIN",
        isPrimary: true,
        status: pUser ? pUser.status : "ACTIVE"
      });
    }

    return managers;
  },

  /**
   * Retrieves all stores (single-pass O(S+U) with optional manager population)
   */
  getAllStores: function(includeInactive, includeManagers) {
    const withManagers = (includeManagers !== false);
    const rawStores = this._loadStoresRaw();
    const usersIdx = withManagers ? this._loadUsersParsed() : null;
    const stores = [];

    for (let i = 0; i < rawStores.length; i++) {
      const s = rawStores[i];
      if (!includeInactive && s.status !== "ACTIVE") continue;

      const managers = withManagers
        ? this._buildManagersForStore(s.storeId, s.primaryAdminEmail, usersIdx)
        : [];

      stores.push({
        storeId: s.storeId,
        storeName: s.storeName,
        latitude: s.latitude,
        longitude: s.longitude,
        radiusMeters: s.radiusMeters,
        primaryAdminEmail: s.primaryAdminEmail,
        managerEmails: s.managerEmails,
        regionalManagerEmails: s.regionalManagerEmails.slice(),
        regionalManagerEmailsRaw: s.regionalManagerEmailsRaw,
        regionName: s.regionName,
        managers: managers,
        status: s.status,
        createdBy: s.createdBy,
        createdAt: s.createdAt
      });
    }
    return stores;
  },

  /**
   * Retrieves all active stores
   */
  getActiveStores: function(includeManagers) {
    return this.getAllStores(false, includeManagers);
  },

  /**
   * Retrieves a single Store by ID OR Store Name (flexible matching)
   */
  getStoreById: function(storeIdOrName) {
    if (!storeIdOrName) return null;
    const rawStores = this._loadStoresRaw();
    const query = String(storeIdOrName).trim().toUpperCase();

    for (let i = 0; i < rawStores.length; i++) {
      const s = rawStores[i];
      if (s.storeId.toUpperCase() === query || s.storeName.toUpperCase() === query) {
        const usersIdx = this._loadUsersParsed();
        return {
          rowIndex: s.rowIndex,
          storeId: s.storeId,
          storeName: s.storeName,
          latitude: s.latitude,
          longitude: s.longitude,
          radiusMeters: s.radiusMeters,
          primaryAdminEmail: s.primaryAdminEmail,
          managerEmails: s.managerEmails,
          regionalManagerEmails: s.regionalManagerEmails.slice(),
          regionalManagerEmailsRaw: s.regionalManagerEmailsRaw,
          regionName: s.regionName,
          managers: this._buildManagersForStore(s.storeId, s.primaryAdminEmail, usersIdx),
          status: s.status,
          createdBy: s.createdBy,
          createdAt: s.createdAt
        };
      }
    }
    return null;
  },

  /**
   * Retrieves all managers assigned to a store (supports multiple managers)
   */
  getStoreManagers: function(storeId, optionalPrimaryEmail) {
    return this._buildManagersForStore(storeId, optionalPrimaryEmail, null);
  },

  /**
   * Adds or promotes a manager to an existing store (Multi-Manager)
   */
  addStoreManager: function(storeId, email, fullName, employeeCode, isPrimary, callerEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const cleanEmail = String(email).trim().toLowerCase();
      const store = this.getStoreById(storeId);
      if (!store) throw new Error("Store not found: " + storeId);

      let user = this.findUserByEmail(cleanEmail);
      if (user) {
        this.updateUser(cleanEmail, {
          role: "STORE_ADMIN",
          assignedStoreId: store.storeId,
          fullName: fullName ? fullName.trim() : user.fullName,
          status: "ACTIVE"
        });
      } else {
        const empCode = employeeCode ? employeeCode.trim().toUpperCase() : ("MGR-" + Math.floor(1000 + Math.random() * 9000));
        this.insertUser({
          email: cleanEmail,
          fullName: fullName ? fullName.trim() : "Store Manager",
          employeeCode: empCode,
          role: "STORE_ADMIN",
          assignedStoreId: store.storeId,
          reportingManagerEmail: callerEmail || "",
          status: "ACTIVE"
        });
      }

      // If isPrimary or store has no primary admin, set primary
      if (isPrimary || !store.primaryAdminEmail) {
        this.setPrimaryStoreManager(store.storeId, cleanEmail);
      }

      this.syncStoreManagerEmails(store.storeId);
      return this.getStoreById(store.storeId);
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Removes a manager from a store
   */
  removeStoreManager: function(storeId, email, callerEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const cleanEmail = String(email).trim().toLowerCase();
      const store = this.getStoreById(storeId);
      if (!store) throw new Error("Store not found.");

      const user = this.findUserByEmail(cleanEmail);
      if (user && String(user.assignedStoreId).trim().toUpperCase() === String(store.storeId).trim().toUpperCase()) {
        this.updateUser(cleanEmail, {
          assignedStoreId: "",
          status: "INACTIVE"
        });
      }

      // If removed user was primary, reassign primary to another manager if available
      const remainingManagers = this.getStoreManagers(store.storeId);
      const remainingActive = remainingManagers.filter(m => m.email !== cleanEmail);
      const nextPrimary = remainingActive.length > 0 ? remainingActive[0].email : "";

      if (store.primaryAdminEmail === cleanEmail) {
        this.setPrimaryStoreManager(store.storeId, nextPrimary);
      }

      this.syncStoreManagerEmails(store.storeId);
      return this.getStoreById(store.storeId);
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Sets the designated primary manager for a store
   */
  setPrimaryStoreManager: function(storeId, email) {
    const store = this.getStoreById(storeId);
    if (!store) return null;
    const cleanEmail = String(email || "").trim().toLowerCase();
    const sheet = this.getTab(this.TAB_STORES);
    sheet.getRange(store.rowIndex, 6).setValue(cleanEmail);
    this._invalidateStoresCache();
    this.syncStoreManagerEmails(storeId);
    return this.getStoreById(storeId);
  },

  /**
   * Synchronizes the Manager_Emails column in the Stores sheet
   */
  syncStoreManagerEmails: function(storeId) {
    const store = this.getStoreById(storeId);
    if (!store) return;
    const sheet = this.getTab(this.TAB_STORES);
    const lastCol = sheet.getLastColumn();
    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
    let colIdx = headers.indexOf("Manager_Emails") + 1;

    // If Manager_Emails column missing, append it
    if (colIdx <= 0) {
      sheet.getRange(1, lastCol + 1).setValue("Manager_Emails");
      colIdx = lastCol + 1;
    }

    const managers = this.getStoreManagers(store.storeId);
    const emailList = managers.map(m => m.email).join(", ");
    sheet.getRange(store.rowIndex, colIdx).setValue(emailList);
    this._invalidateStoresCache();
  },

  /**
   * Retrieves all stores assigned to a Regional Manager (Many-to-Many)
   */
  getStoresForRegionalManager: function(rmEmail) {
    if (!rmEmail) return [];
    const cleanEmail = String(rmEmail).trim().toLowerCase();
    const allStores = this.getActiveStores(false);
    return allStores.filter(s => {
      if (s.regionalManagerEmails && s.regionalManagerEmails.includes(cleanEmail)) return true;
      if (s.primaryAdminEmail && s.primaryAdminEmail === cleanEmail) return true;
      return false;
    });
  },

  /**
   * Retrieves all Regional Managers assigned to a specific store
   */
  getStoreRegionalManagers: function(storeId) {
    const store = this.getStoreById(storeId);
    if (!store) return [];
    const emails = store.regionalManagerEmails || [];
    const allUsers = this.getAllUsers();
    const userMap = {};
    allUsers.forEach(u => {
      userMap[String(u.email).trim().toLowerCase()] = u;
    });

    return emails.map(email => {
      const u = userMap[email];
      return {
        email: email,
        fullName: u ? u.fullName : email,
        employeeCode: u ? u.employeeCode : "RM",
        role: "REGIONAL_MANAGER",
        status: u ? u.status : "ACTIVE"
      };
    });
  },

  /**
   * Adds a Regional Manager to a Store (Many-to-Many)
   */
  addStoreRegionalManager: function(storeId, rmEmail, rmName, rmCode, callerEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const cleanEmail = String(rmEmail).trim().toLowerCase();
      const store = this.getStoreById(storeId);
      if (!store) throw new Error("Store not found: " + storeId);

      // Ensure user exists as REGIONAL_MANAGER
      let user = this.findUserByEmail(cleanEmail);
      if (user) {
        if (user.role !== "SUPER_ADMIN") {
          this.updateUser(cleanEmail, {
            role: "REGIONAL_MANAGER",
            fullName: rmName ? rmName.trim() : user.fullName,
            status: "ACTIVE"
          });
        }
      } else {
        const empCode = rmCode ? rmCode.trim().toUpperCase() : ("RM-" + Math.floor(1000 + Math.random() * 9000));
        this.insertUser({
          email: cleanEmail,
          fullName: rmName ? rmName.trim() : "Regional Manager",
          employeeCode: empCode,
          role: "REGIONAL_MANAGER",
          assignedStoreId: store.storeId,
          reportingManagerEmail: callerEmail || "",
          status: "ACTIVE"
        });
      }

      // Update store's Regional_Manager_Emails
      const currentList = store.regionalManagerEmails ? [...store.regionalManagerEmails] : [];
      if (!currentList.includes(cleanEmail)) {
        currentList.push(cleanEmail);
      }

      const sheet = this.getTab(this.TAB_STORES);
      const lastCol = sheet.getLastColumn();
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
      let colIdx = headers.indexOf("Regional_Manager_Emails") + 1;
      if (colIdx <= 0) {
        sheet.getRange(1, lastCol + 1).setValue("Regional_Manager_Emails");
        colIdx = lastCol + 1;
      }

      sheet.getRange(store.rowIndex, colIdx).setValue(currentList.join(", "));
      this._invalidateStoresCache();
      return this.getStoreById(store.storeId);
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Removes a Regional Manager from a Store
   */
  removeStoreRegionalManager: function(storeId, rmEmail, callerEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const cleanEmail = String(rmEmail).trim().toLowerCase();
      const store = this.getStoreById(storeId);
      if (!store) throw new Error("Store not found: " + storeId);

      const currentList = store.regionalManagerEmails ? [...store.regionalManagerEmails] : [];
      const updatedList = currentList.filter(e => e !== cleanEmail);

      const sheet = this.getTab(this.TAB_STORES);
      const lastCol = sheet.getLastColumn();
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
      let colIdx = headers.indexOf("Regional_Manager_Emails") + 1;
      if (colIdx <= 0) {
        sheet.getRange(1, lastCol + 1).setValue("Regional_Manager_Emails");
        colIdx = lastCol + 1;
      }

      sheet.getRange(store.rowIndex, colIdx).setValue(updatedList.join(", "));
      this._invalidateStoresCache();
      return this.getStoreById(store.storeId);
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Sets the full list of Regional Managers for a Store
   */
  setStoreRegionalManagers: function(storeId, rmEmailsList) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const store = this.getStoreById(storeId);
      if (!store) throw new Error("Store not found: " + storeId);

      const cleanList = Array.isArray(rmEmailsList) 
        ? rmEmailsList.map(e => String(e).trim().toLowerCase()).filter(Boolean)
        : String(rmEmailsList || "").split(',').map(e => String(e).trim().toLowerCase()).filter(Boolean);

      const sheet = this.getTab(this.TAB_STORES);
      const lastCol = sheet.getLastColumn();
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
      let colIdx = headers.indexOf("Regional_Manager_Emails") + 1;
      if (colIdx <= 0) {
        sheet.getRange(1, lastCol + 1).setValue("Regional_Manager_Emails");
        colIdx = lastCol + 1;
      }

      sheet.getRange(store.rowIndex, colIdx).setValue(cleanList.join(", "));
      this._invalidateStoresCache();
      return this.getStoreById(store.storeId);
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Batch upsert staff roster for a Mother Hub (Exclusively invoked by RM or Super Admin)
   */
  batchUpsertHubRoster: function(storeId, rosterRows, callerEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(15000);
    } catch (e) {}

    try {
      const store = this.getStoreById(storeId);
      if (!store) throw new Error("Store not found: " + storeId);

      if (!Array.isArray(rosterRows) || rosterRows.length === 0) {
        throw new Error("No roster entries provided for upload.");
      }

      let upsertCount = 0;
      const hubManagerEmails = [];

      rosterRows.forEach((row, idx) => {
        if (!row.email) return;
        const cleanEmail = String(row.email).trim().toLowerCase();
        if (!cleanEmail || cleanEmail.indexOf('@') === -1) return;

        const fullName = String(row.fullName || row.name || cleanEmail.split('@')[0]).trim();
        const empCode = String(row.employeeCode || row.empCode || ("EMP-" + Math.floor(1000 + Math.random() * 9000))).trim().toUpperCase();
        const isManager = String(row.designation || row.role || "").toUpperCase().indexOf("MGR") > -1 || String(row.designation || "").toUpperCase().indexOf("MANAGER") > -1;

        if (isManager) {
          hubManagerEmails.push(cleanEmail);
        }

        const existing = this.findUserByEmail(cleanEmail);
        if (existing) {
          if (existing.role === 'SUPER_ADMIN') {
            // Top-level Super Admin cannot be downgraded or altered by Regional Manager roster uploads
            return;
          }
          this.updateUser(cleanEmail, {
            fullName: fullName,
            employeeCode: empCode,
            assignedStoreId: store.storeId,
            role: "USER", // All hub staff and hub managers are role USER!
            status: "ACTIVE"
          });
        } else {
          this.insertUser({
            email: cleanEmail,
            fullName: fullName,
            employeeCode: empCode,
            role: "USER", // All hub staff and hub managers are role USER!
            assignedStoreId: store.storeId,
            reportingManagerEmail: callerEmail || "",
            status: "ACTIVE"
          });
        }
        upsertCount++;
      });

      // Update store manager emails if any manager designations were provided
      if (hubManagerEmails.length > 0) {
        const sheet = this.getTab(this.TAB_STORES);
        const existingMgrs = store.managerEmails ? store.managerEmails.split(',').map(e => e.trim().toLowerCase()) : [];
        const mergedMgrs = Array.from(new Set([...existingMgrs, ...hubManagerEmails]));
        sheet.getRange(store.rowIndex, 10).setValue(mergedMgrs.join(", "));
        this._invalidateStoresCache();
      }

      return {
        success: true,
        count: upsertCount,
        storeId: store.storeId,
        storeName: store.storeName
      };
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Adds a single staff member or manager to a Mother Hub
   */
  addSingleStaffToHub: function(storeId, email, fullName, employeeCode, designation, callerEmail) {
    return this.batchUpsertHubRoster(storeId, [{
      email: email,
      fullName: fullName,
      employeeCode: employeeCode,
      designation: designation
    }], callerEmail);
  },

  /**
   * Removes or deactivates a staff member from a Mother Hub
   */
  removeStaffFromHub: function(storeId, email, callerEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const cleanEmail = String(email).trim().toLowerCase();
      const user = this.findUserByEmail(cleanEmail);
      if (user) {
        if (user.role === 'SUPER_ADMIN') {
          throw new Error("Super Admin is the top-level authority and cannot be removed from any Mother Hub.");
        }
        this.updateUser(cleanEmail, {
          assignedStoreId: "",
          status: "INACTIVE"
        });
      }
      return { success: true, email: cleanEmail };
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Aggregates KPIs across multiple Mother Hubs for a Regional Manager
   */
  getRegionalAggregatedKpis: function(storeIds) {
    const validStoreIds = (Array.isArray(storeIds) ? storeIds : [storeIds]).map(id => String(id).trim().toUpperCase());
    const allUsers = this.getAllUsers();
    const todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");

    let totalStaff = 0;
    const storeStaffEmails = new Set();
    allUsers.forEach(u => {
      const uStore = String(u.assignedStoreId || "").trim().toUpperCase();
      if (validStoreIds.includes(uStore) && u.status === 'ACTIVE' && u.isValidRole && u.role !== 'EXEMPT') {
        totalStaff++;
        storeStaffEmails.add(String(u.email).trim().toLowerCase());
      }
    });

    const data = this._getRawValues(this.TAB_LOGS);
    const yesterdayStr = this._addDaysToDateStr(todayStr, -1);
    const nowMs = Date.now();
    const maxShiftMs = this.MAX_SHIFT_MINUTES * 60000;
    const checkedInEmails = new Set();
    const checkedOutEmails = new Set();
    const latestUserLogs = {};

    for (let i = 1; i < data.length; i++) {
      const logStoreId = String(data[i][5] || "").trim().toUpperCase();
      if (!validStoreIds.includes(logStoreId)) continue;

      const email = String(data[i][2] || "").trim().toLowerCase();
      const ts = String(data[i][1] || "");
      const checkType = String(data[i][8] || "").trim().toUpperCase();

      if (ts.startsWith(todayStr)) {
        if (checkType === 'CHECK_IN') checkedInEmails.add(email);
        if (checkType === 'CHECK_OUT') checkedOutEmails.add(email);
      }
      if (ts.startsWith(todayStr) || ts.startsWith(yesterdayStr)) {
        const ms = new Date(ts).getTime();
        if (!latestUserLogs[email] || (!isNaN(ms) && ms >= latestUserLogs[email].ms)) {
          latestUserLogs[email] = { type: checkType, ms: isNaN(ms) ? 0 : ms };
        }
      }
    }

    let onDutyNow = 0;
    Object.keys(latestUserLogs).forEach(e => {
      const rec = latestUserLogs[e];
      if (rec.type === 'CHECK_IN' && rec.ms > 0 && (nowMs - rec.ms) <= maxShiftMs) {
        onDutyNow++;
      }
    });

    const otStats = this._computeTodayNineHourStats(data, todayStr, validStoreIds);

    return {
      managedHubsCount: validStoreIds.length,
      totalStaff: totalStaff,
      checkedInToday: checkedInEmails.size,
      checkedOutToday: checkedOutEmails.size,
      onDutyNow: onDutyNow,
      absentToday: Math.max(0, totalStaff - checkedInEmails.size),
      completed9hToday: otStats.completed9hToday,
      overtimeStaffToday: otStats.overtimeStaffToday,
      totalOvertimeMinutesToday: otStats.totalOvertimeMinutesToday,
      totalOvertimeFormattedToday: otStats.totalOvertimeFormattedToday
    };
  },

  /**
   * Generates next sequential Store ID: STR-001, STR-002, etc.
   */
  getNextStoreId: function() {
    const rawStores = this._loadStoresRaw();
    let maxNum = 0;
    for (let i = 0; i < rawStores.length; i++) {
      const match = String(rawStores[i].storeId).match(/^STR-(\d+)$/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }
    const nextNum = maxNum + 1;
    return "STR-" + String(nextNum).padStart(3, "0");
  },

  /**
   * Upserts a store (Create if new, Update if Store_ID matches) with lock protection
   */
  upsertStore: function(storeData, creatorEmail) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
    } catch (e) {}

    try {
      const sheet = this.getTab(this.TAB_STORES);
      const data = sheet.getDataRange().getValues();
      let targetRow = -1;

      if (storeData.storeId) {
        for (let i = 1; i < data.length; i++) {
          if (String(data[i][0]).toUpperCase() === String(storeData.storeId).toUpperCase()) {
            targetRow = i + 1;
            break;
          }
        }
      }

      const storeId = (targetRow > 0 && storeData.storeId) ? storeData.storeId : (storeData.storeId || this.getNextStoreId());
      const now = new Date().toISOString();

      const rowValues = [
        storeId,
        storeData.storeName,
        Number(storeData.latitude),
        Number(storeData.longitude),
        Number(storeData.radiusMeters) || 100,
        storeData.primaryAdminEmail ? storeData.primaryAdminEmail.trim().toLowerCase() : "",
        storeData.status || "ACTIVE",
        creatorEmail || "SUPER_ADMIN",
        now,
        storeData.managerEmails || ""
      ];

      if (targetRow > 0) {
        sheet.getRange(targetRow, 1, 1, rowValues.length).setValues([rowValues]);
      } else {
        sheet.appendRow(rowValues);
      }
      this._invalidateStoresCache();
      return storeId;
    } finally {
      lock.releaseLock();
    }
  },

  /**
   * Deactivates a store
   */
  deactivateStore: function(storeId) {
    const store = this.getStoreById(storeId);
    if (!store) return false;
    const sheet = this.getTab(this.TAB_STORES);
    sheet.getRange(store.rowIndex, 7).setValue("INACTIVE");
    this._invalidateStoresCache();
    return true;
  },

  /**
   * Appends an attendance record with atomic session pairing & shift duration calculation
   */
  appendAttendanceLog: function(log) {
    const sheet = this.getTab(this.TAB_LOGS);
    const logId = "LOG-" + Utilities.getUuid().slice(0, 10).toUpperCase();
    const timestamp = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd'T'HH:mm:ssXXX");

    let sessionId = log.sessionId || "";
    let workDurationMinutes = (log.workDurationMinutes !== undefined && log.workDurationMinutes !== null && log.workDurationMinutes !== "") ? Number(log.workDurationMinutes) : "";

    // Automatic Session Pairing for CHECK_OUT
    if (log.checkType === 'CHECK_OUT') {
      const data = sheet.getDataRange().getValues();
      const emailNorm = String(log.email).trim().toLowerCase();
      let openCheckInRow = -1;
      let openCheckInTs = null;
      let openCheckInSessionId = "";

      // Scan backwards to find the user's latest unclosed CHECK_IN
      for (let i = data.length - 1; i >= 1; i--) {
        const rowEmail = String(data[i][2]).trim().toLowerCase();
        const rowType = String(data[i][8]);
        if (rowEmail === emailNorm) {
          if (rowType === 'CHECK_IN') {
            openCheckInRow = i + 1;
            openCheckInTs = data[i][1];
            openCheckInSessionId = data[i][16] || "";
            break;
          } else if (rowType === 'CHECK_OUT') {
            // Already closed earlier shift
            break;
          }
        }
      }

      if (openCheckInRow > 0 && openCheckInTs) {
        const inDate = new Date(openCheckInTs);
        const outDate = new Date();
        const rawDur = Math.max(0, Math.round((outDate.getTime() - inDate.getTime()) / 60000));
        if (rawDur <= this.MAX_SHIFT_MINUTES) {
          sessionId = openCheckInSessionId || ("SES-" + Utilities.getUuid().slice(0, 8).toUpperCase());
          workDurationMinutes = rawDur;

          // If open check-in was missing sessionId, backfill it in column 17
          if (!openCheckInSessionId && sheet.getLastColumn() >= 17) {
            sheet.getRange(openCheckInRow, 17).setValue(sessionId);
          }
        } else {
          // Guard: stale >24h unclosed check-in is not paired as a multi-day shift
          sessionId = "SES-" + Utilities.getUuid().slice(0, 8).toUpperCase();
          workDurationMinutes = 0;
        }
      } else {
        sessionId = "SES-" + Utilities.getUuid().slice(0, 8).toUpperCase();
        workDurationMinutes = 0;
      }
    } else if (log.checkType === 'CHECK_IN') {
      if (!sessionId) {
        sessionId = "SES-" + Utilities.getUuid().slice(0, 8).toUpperCase();
      }
    }

    const shift9hStatus = (log.checkType === 'CHECK_OUT')
      ? ((Number(workDurationMinutes) >= this.SHIFT_TARGET_MINUTES) ? "MET_9H" : "UNDER_9H")
      : "";

    const row = [
      logId,
      timestamp,
      log.email,
      log.fullName,
      log.employeeCode,
      log.storeId,
      log.storeName,
      log.reportingManagerEmail || "",
      log.checkType,
      log.userLat,
      log.userLng,
      log.distanceMeters,
      log.accuracyMeters,
      log.deviceType,
      log.selfieDriveUrl,
      log.verificationStatus,
      sessionId,
      workDurationMinutes,
      shift9hStatus
    ];

    sheet.appendRow(row);
    this._invalidateLogsCache();
    return logId;
  },

  /**
   * Computes both real-time shift status AND paired history in a single pass over logs
   */
  getUserShiftAndHistory: function(email, limit) {
    const emptyShift = { status: 'NOT_CHECKED_IN', activeShift: null, todayShifts: [], totalTodayMinutes: 0, totalTodayFormatted: "0m" };
    if (!email) return { shiftStatus: emptyShift, pairedHistory: [] };

    const data = this._getRawValues(this.TAB_LOGS);
    if (data.length <= 1) return { shiftStatus: emptyShift, pairedHistory: [] };

    const emailNorm = String(email).trim().toLowerCase();
    const userLogs = [];
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][2]).trim().toLowerCase() === emailNorm) {
        userLogs.push(this._formatLogRow(data[i]));
      }
    }

    if (userLogs.length === 0) return { shiftStatus: emptyShift, pairedHistory: [] };

    const todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
    const shiftStatus = this._computeShiftStatusFromLogs(userLogs, todayStr);
    const pairedHistory = this._computePairedHistoryFromLogs(userLogs, todayStr, limit);

    return { shiftStatus: shiftStatus, pairedHistory: pairedHistory };
  },

  /**
   * Shared chronological pairing engine supporting overnight (midnight-crossing) shifts.
   * Pairs CHECK_IN -> CHECK_OUT globally first, then anchors each shift to its check-in date.
   */
  _pairUserLogsChronologically: function(logs, todayStr) {
    if (!logs || logs.length === 0) return [];
    const sorted = logs.slice().sort((a, b) => {
      const tA = new Date(a.timestamp).getTime();
      const tB = new Date(b.timestamp).getTime();
      if (!isNaN(tA) && !isNaN(tB) && tA !== tB) return tA - tB;
      return String(a.timestamp || "").localeCompare(String(b.timestamp || ""));
    });

    const yesterdayStr = this._addDaysToDateStr(todayStr, -1);
    const nowMs = Date.now();
    const maxShiftMs = this.MAX_SHIFT_MINUTES * 60000;
    const sessions = [];
    let pendingIn = null;

    const makeIncomplete = (inLog) => {
      const inDateStr = String(inLog.timestamp || "").substring(0, 10);
      return {
        shiftDateStr: inDateStr,
        inDateStr: inDateStr,
        outDateStr: "",
        isOvernight: false,
        sessionId: inLog.sessionId,
        email: inLog.email,
        fullName: inLog.fullName,
        employeeCode: inLog.employeeCode,
        storeId: inLog.storeId,
        storeName: inLog.storeName,
        checkInLogId: inLog.logId,
        checkInTime: this._formatTimeOnly(inLog.timestamp),
        checkInTimestamp: inLog.timestamp,
        checkInPhotoUrl: inLog.selfieDriveUrl,
        checkInDistance: inLog.distanceMeters,
        checkInAccuracy: inLog.accuracyMeters,
        checkOutTime: "Missing Check-Out",
        checkOutTimestamp: "",
        checkOutPhotoUrl: "",
        checkOutDistance: null,
        durationMinutes: 0,
        durationFormatted: "Incomplete (Review Required)",
        status: "INCOMPLETE",
        verificationStatus: inLog.verificationStatus
      };
    };

    const makeUnmatchedOut = (outLog) => {
      const outDateStr = String(outLog.timestamp || "").substring(0, 10);
      return {
        shiftDateStr: outDateStr,
        inDateStr: "",
        outDateStr: outDateStr,
        isOvernight: false,
        sessionId: outLog.sessionId,
        email: outLog.email,
        fullName: outLog.fullName,
        employeeCode: outLog.employeeCode,
        storeId: outLog.storeId,
        storeName: outLog.storeName,
        checkInLogId: "",
        checkInTime: "No Matching In",
        checkInTimestamp: "",
        checkInPhotoUrl: "",
        checkInDistance: null,
        checkInAccuracy: null,
        checkOutTime: this._formatTimeOnly(outLog.timestamp),
        checkOutTimestamp: outLog.timestamp,
        checkOutPhotoUrl: outLog.selfieDriveUrl,
        checkOutDistance: outLog.distanceMeters,
        durationMinutes: 0,
        durationFormatted: "--",
        status: "UNMATCHED_CHECKOUT",
        verificationStatus: outLog.verificationStatus
      };
    };

    for (let i = 0; i < sorted.length; i++) {
      const log = sorted[i];
      if (log.checkType === 'CHECK_IN') {
        if (pendingIn) {
          sessions.push(makeIncomplete(pendingIn));
        }
        pendingIn = log;
      } else if (log.checkType === 'CHECK_OUT') {
        if (pendingIn) {
          const inMs = new Date(pendingIn.timestamp).getTime();
          const outMs = new Date(log.timestamp).getTime();
          const diffMs = (!isNaN(inMs) && !isNaN(outMs)) ? (outMs - inMs) : 0;

          if (diffMs < 0 || diffMs > maxShiftMs) {
            sessions.push(makeIncomplete(pendingIn));
            sessions.push(makeUnmatchedOut(log));
            pendingIn = null;
          } else {
            const dur = Math.max(0, Math.round(diffMs / 60000));
            const inDateStr = String(pendingIn.timestamp || "").substring(0, 10);
            const outDateStr = String(log.timestamp || "").substring(0, 10);
            const isOvernight = !!(inDateStr && outDateStr && outDateStr > inDateStr);
            const outTimeLabel = this._formatTimeOnly(log.timestamp) + (isOvernight ? " (+1d)" : "");

            sessions.push({
              shiftDateStr: inDateStr,
              inDateStr: inDateStr,
              outDateStr: outDateStr,
              isOvernight: isOvernight,
              sessionId: log.sessionId || pendingIn.sessionId,
              email: log.email || pendingIn.email,
              fullName: log.fullName || pendingIn.fullName,
              employeeCode: log.employeeCode || pendingIn.employeeCode,
              storeId: log.storeId || pendingIn.storeId,
              storeName: log.storeName || pendingIn.storeName,
              checkInLogId: pendingIn.logId,
              checkInTime: this._formatTimeOnly(pendingIn.timestamp),
              checkInTimestamp: pendingIn.timestamp,
              checkInPhotoUrl: pendingIn.selfieDriveUrl,
              checkInDistance: pendingIn.distanceMeters,
              checkInAccuracy: pendingIn.accuracyMeters,
              checkOutTime: outTimeLabel,
              checkOutTimestamp: log.timestamp,
              checkOutPhotoUrl: log.selfieDriveUrl,
              checkOutDistance: log.distanceMeters,
              durationMinutes: dur,
              durationFormatted: this._formatDuration(dur),
              status: "COMPLETED",
              verificationStatus: log.verificationStatus || pendingIn.verificationStatus
            });
            pendingIn = null;
          }
        } else {
          sessions.push(makeUnmatchedOut(log));
        }
      }
    }

    if (pendingIn) {
      const inDateStr = String(pendingIn.timestamp || "").substring(0, 10);
      const inMs = new Date(pendingIn.timestamp).getTime();
      const elapsedMs = !isNaN(inMs) ? Math.max(0, nowMs - inMs) : 0;
      const canBeOnDuty = (inDateStr === todayStr || inDateStr === yesterdayStr) && elapsedMs <= maxShiftMs;

      if (canBeOnDuty) {
        const currElapsedMins = Math.max(0, Math.round(elapsedMs / 60000));
        const isOvernightActive = (inDateStr === yesterdayStr);
        sessions.push({
          shiftDateStr: inDateStr,
          inDateStr: inDateStr,
          outDateStr: "",
          isOvernight: isOvernightActive,
          sessionId: pendingIn.sessionId,
          email: pendingIn.email,
          fullName: pendingIn.fullName,
          employeeCode: pendingIn.employeeCode,
          storeId: pendingIn.storeId,
          storeName: pendingIn.storeName,
          checkInLogId: pendingIn.logId,
          checkInTime: this._formatTimeOnly(pendingIn.timestamp),
          checkInTimestamp: pendingIn.timestamp,
          checkInPhotoUrl: pendingIn.selfieDriveUrl,
          checkInDistance: pendingIn.distanceMeters,
          checkInAccuracy: pendingIn.accuracyMeters,
          checkOutTime: "On Duty",
          checkOutTimestamp: "",
          checkOutPhotoUrl: "",
          checkOutDistance: null,
          durationMinutes: currElapsedMins,
          durationFormatted: this._formatDuration(currElapsedMins) + " (In Progress)",
          elapsedSeconds: Math.floor(elapsedMs / 1000),
          status: "ON_DUTY",
          verificationStatus: pendingIn.verificationStatus
        });
      } else {
        sessions.push(makeIncomplete(pendingIn));
      }
    }

    return sessions;
  },

  _computeShiftStatusFromLogs: function(userLogs, todayStr) {
    if (!userLogs || userLogs.length === 0) {
      return { status: 'NOT_CHECKED_IN', activeShift: null, todayShifts: [], totalTodayMinutes: 0, totalTodayFormatted: "0m" };
    }

    const sessions = this._pairUserLogsChronologically(userLogs, todayStr);
    const activeSession = sessions.find(s => s.status === 'ON_DUTY') || null;
    const relevantTodaySessions = sessions.filter(s =>
      s.shiftDateStr === todayStr || s.outDateStr === todayStr || s.status === 'ON_DUTY'
    );

    let currentStatus = 'NOT_CHECKED_IN';
    let activeShift = null;
    let totalTodayMinutes = 0;

    if (activeSession) {
      currentStatus = 'ON_DUTY';
      const elapsedSeconds = activeSession.elapsedSeconds || 0;
      const elapsedMinutes = Math.floor(elapsedSeconds / 60);
      activeShift = {
        logId: activeSession.checkInLogId,
        sessionId: activeSession.sessionId,
        storeId: activeSession.storeId,
        storeName: activeSession.storeName,
        checkInTimestamp: activeSession.checkInTimestamp,
        checkInDateStr: activeSession.inDateStr,
        isOvernight: activeSession.isOvernight,
        checkInTimeFormatted: activeSession.checkInTime + (activeSession.isOvernight ? " (Prev Day)" : ""),
        checkInPhotoUrl: activeSession.checkInPhotoUrl,
        distanceMeters: activeSession.checkInDistance,
        accuracyMeters: activeSession.checkInAccuracy,
        elapsedSeconds: elapsedSeconds,
        elapsedFormatted: this._formatDuration(elapsedMinutes)
      };
    } else if (relevantTodaySessions.some(s => s.status === 'COMPLETED')) {
      currentStatus = 'SHIFT_COMPLETED';
    }

    const todayShifts = relevantTodaySessions.map(s => {
      if (s.status === 'COMPLETED') {
        totalTodayMinutes += (Number(s.durationMinutes) || 0);
      }
      return {
        sessionId: s.sessionId,
        storeId: s.storeId,
        storeName: s.storeName,
        isOvernight: s.isOvernight,
        checkInTime: s.checkInTime,
        checkInTimestamp: s.checkInTimestamp,
        checkInPhotoUrl: s.checkInPhotoUrl,
        checkInDistance: s.checkInDistance,
        checkOutTime: s.checkOutTime,
        checkOutTimestamp: s.checkOutTimestamp,
        checkOutPhotoUrl: s.checkOutPhotoUrl,
        checkOutDistance: s.checkOutDistance,
        durationMinutes: s.durationMinutes,
        durationFormatted: s.durationFormatted,
        status: s.status,
        verificationStatus: s.verificationStatus
      };
    });

    const activeElapsedMins = activeShift ? Math.floor((activeShift.elapsedSeconds || 0) / 60) : 0;
    const activeTotalDayMins = totalTodayMinutes + activeElapsedMins;
    const activeOtMins = this._calcOvertimeMinutes(activeTotalDayMins);
    if (activeShift) {
      activeShift.overtimeMinutes = activeOtMins;
      activeShift.overtimeFormatted = this._formatDuration(activeOtMins);
      activeShift.isOvertime = (activeOtMins > 0);
    }

    const todayOvertimeMinutes = this._calcOvertimeMinutes(activeTotalDayMins);

    return {
      status: currentStatus,
      activeShift: activeShift,
      todayShifts: todayShifts,
      totalTodayMinutes: totalTodayMinutes,
      totalTodayFormatted: this._formatDuration(totalTodayMinutes),
      todayOvertimeMinutes: todayOvertimeMinutes,
      todayOvertimeFormatted: this._formatDuration(todayOvertimeMinutes),
      isOvertimeToday: (todayOvertimeMinutes > 0)
    };
  },

  _computePairedHistoryFromLogs: function(userLogs, todayStr, limit) {
    if (!userLogs || userLogs.length === 0) return [];

    const sessions = this._pairUserLogsChronologically(userLogs, todayStr);
    const dateMap = {};
    sessions.forEach(s => {
      const key = s.shiftDateStr || String(s.checkInTimestamp || s.checkOutTimestamp || "").substring(0, 10);
      if (!key) return;
      if (!dateMap[key]) dateMap[key] = [];
      dateMap[key].push(s);
    });

    const sortedDates = Object.keys(dateMap).sort().reverse();
    const maxDays = limit || 15;
    const history = [];

    sortedDates.slice(0, maxDays).forEach(dateStr => {
      const daySessions = dateMap[dateStr];
      let totalDayMinutes = 0;
      const shifts = daySessions.map(s => {
        if (s.status === 'COMPLETED') {
          totalDayMinutes += (Number(s.durationMinutes) || 0);
        }
        return {
          sessionId: s.sessionId,
          storeId: s.storeId,
          storeName: s.storeName,
          isOvernight: s.isOvernight,
          inDateStr: s.inDateStr,
          outDateStr: s.outDateStr,
          checkInTime: s.checkInTime,
          checkInTimestamp: s.checkInTimestamp,
          checkInPhotoUrl: s.checkInPhotoUrl,
          checkInDistance: s.checkInDistance,
          checkOutTime: s.checkOutTime,
          checkOutTimestamp: s.checkOutTimestamp,
          checkOutPhotoUrl: s.checkOutPhotoUrl,
          checkOutDistance: s.checkOutDistance,
          durationMinutes: s.durationMinutes,
          durationFormatted: s.status === 'ON_DUTY' ? (this._formatDuration(s.durationMinutes) + " (On Duty)") : s.durationFormatted,
          status: s.status,
          verificationStatus: s.verificationStatus
        };
      });

      const dObj = new Date(dateStr + "T00:00:00");
      const dateFormatted = !isNaN(dObj.getTime())
        ? (dateStr === todayStr ? "Today · " : "") + Utilities.formatDate(dObj, "Asia/Kolkata", "EEEE, d MMM yyyy")
        : dateStr;
      const dayOtMinutes = this._calcOvertimeMinutes(totalDayMinutes);

      history.push({
        dateStr: dateStr,
        dateFormatted: dateFormatted,
        isToday: (dateStr === todayStr),
        totalDayMinutes: totalDayMinutes,
        totalDayFormatted: this._formatDuration(totalDayMinutes),
        overtimeMinutes: dayOtMinutes,
        overtimeFormatted: this._formatDuration(dayOtMinutes),
        isOvertime: (dayOtMinutes > 0),
        shifts: shifts
      });
    });

    return history;
  },

  /**
   * Retrieves ground staff current real-time shift status & today's summary tracker
   */
  getUserShiftStatus: function(email) {
    return this.getUserShiftAndHistory(email, 1).shiftStatus;
  },

  /**
   * Retrieves personal paired attendance history grouped by date
   */
  getPairedUserHistory: function(email, limit) {
    return this.getUserShiftAndHistory(email, limit).pairedHistory;
  },

  /**
   * Advanced Date-Grouped Hierarchical Attendance Ledger for Managers & Super Admins
   */
  getDateGroupedAttendanceLogs: function(callerRole, callerStoreId, callerEmail, filterStoreId, startDate, endDate, sortKey, sortOrder, limit) {
    const data = this._getRawValues(this.TAB_LOGS);
    if (data.length <= 1) {
      return { success: true, dateGroups: [], totalRecords: 0 };
    }

    const callerEmailNorm = String(callerEmail || "").trim().toLowerCase();
    const todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
    const minRawDate = startDate ? this._addDaysToDateStr(startDate, -1) : "";
    const maxRawDate = endDate ? this._addDaysToDateStr(endDate, 1) : "";

    // Filter logs by caller permissions & buffered date window so overnight pairs stay intact
    const filteredLogs = [];
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const logStoreId = String(row[5] || "").trim();
      const logManagerEmail = String(row[7] || "").trim().toLowerCase();
      const ts = String(row[1] || "");
      const datePart = ts.substring(0, 10);

      // 1. Role Scoping
      let isAllowed = false;
      if (callerRole === "SUPER_ADMIN") {
        if (!filterStoreId || filterStoreId === "ALL" || logStoreId === filterStoreId) {
          isAllowed = true;
        }
      } else if (callerRole === "REGIONAL_MANAGER") {
        const allowedStores = Array.isArray(callerStoreId) 
          ? callerStoreId.map(s => String(s).trim().toUpperCase()) 
          : String(callerStoreId || "").split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
        
        if (filterStoreId && filterStoreId !== "ALL") {
          const filterNorm = String(filterStoreId).trim().toUpperCase();
          if (allowedStores.includes(filterNorm) && logStoreId.toUpperCase() === filterNorm) {
            isAllowed = true;
          }
        } else {
          if (allowedStores.includes(logStoreId.toUpperCase())) {
            isAllowed = true;
          }
        }
      } else if (callerRole === "STORE_ADMIN" || callerRole === "USER") {
        if (logStoreId === callerStoreId || logManagerEmail === callerEmailNorm) {
          isAllowed = true;
        }
      }

      if (!isAllowed) continue;

      if (minRawDate && datePart < minRawDate) continue;
      if (maxRawDate && datePart > maxRawDate) continue;

      filteredLogs.push(this._formatLogRow(row));
    }

    if (filteredLogs.length === 0) {
      return { success: true, dateGroups: [], totalRecords: 0 };
    }

    // Group raw logs by user FIRST, pair chronologically (supporting overnight shifts),
    // then bucket paired shifts by shiftDateStr (check-in date).
    const logsByUser = {};
    filteredLogs.forEach(log => {
      const uEmail = String(log.email || "").trim().toLowerCase();
      if (!logsByUser[uEmail]) logsByUser[uEmail] = [];
      logsByUser[uEmail].push(log);
    });

    const dateSessionMap = {};
    const targetMins = this.SHIFT_TARGET_MINUTES;
    Object.keys(logsByUser).forEach(uEmail => {
      const pairedSessions = this._pairUserLogsChronologically(logsByUser[uEmail], todayStr);
      pairedSessions.forEach(s => {
        const dKey = s.shiftDateStr || s.outDateStr || "";
        if (!dKey) return;
        if (startDate && dKey < startDate) return;
        if (endDate && dKey > endDate) return;
        if (!dateSessionMap[dKey]) dateSessionMap[dKey] = {};
        if (!dateSessionMap[dKey][uEmail]) dateSessionMap[dKey][uEmail] = [];
        dateSessionMap[dKey][uEmail].push(s);
      });
    });

    const dateGroups = [];
    const dates = Object.keys(dateSessionMap);

    // Date Sorting
    const isDateAsc = (sortOrder === 'ASC' && (!sortKey || sortKey === 'DATE'));
    dates.sort((a, b) => isDateAsc ? a.localeCompare(b) : b.localeCompare(a));

    dates.forEach(dateStr => {
      const userSessionsMap = dateSessionMap[dateStr];
      const dayRecords = [];
      let totalDayMinutes = 0;
      let completedCount = 0;
      let onDutyCount = 0;
      let incompleteCount = 0;
      let flaggedCount = 0;
      const presentEmails = new Set();
      const nineHourEmails = new Set();
      const overtimeEmails = new Set();
      const userDayMinutesMap = {};
      let totalDayOvertimeMinutes = 0;

      Object.keys(userSessionsMap).forEach(uEmail => {
        const uSessions = userSessionsMap[uEmail];
        presentEmails.add(uEmail);
        let userTotalMins = 0;
        const userRecordsStartIdx = dayRecords.length;

        uSessions.forEach(s => {
          if (s.verificationStatus && s.verificationStatus.indexOf('FLAGGED') > -1) {
            flaggedCount++;
          }

          if (s.status === "COMPLETED") {
            const dur = Number(s.durationMinutes) || 0;
            totalDayMinutes += dur;
            userTotalMins += dur;
            completedCount++;
            const metShift = (dur >= targetMins);
            dayRecords.push({
              sessionId: s.sessionId,
              email: s.email,
              fullName: s.fullName,
              employeeCode: s.employeeCode,
              storeId: s.storeId,
              storeName: s.storeName,
              isOvernight: s.isOvernight,
              inDateStr: s.inDateStr,
              outDateStr: s.outDateStr,
              checkInTime: s.checkInTime,
              checkInTimestamp: s.checkInTimestamp,
              checkInPhotoUrl: s.checkInPhotoUrl,
              checkInDistance: s.checkInDistance,
              checkOutTime: s.checkOutTime,
              checkOutTimestamp: s.checkOutTimestamp,
              checkOutPhotoUrl: s.checkOutPhotoUrl,
              checkOutDistance: s.checkOutDistance,
              durationMinutes: dur,
              durationFormatted: s.durationFormatted,
              status: "COMPLETED",
              verificationStatus: s.verificationStatus,
              isNineHourCompleted: metShift,
              shiftGoalStatus: metShift ? "MET_9H" : "UNDER_9H",
              goalDeltaMinutes: dur - targetMins
            });
          } else if (s.status === "ON_DUTY") {
            const currElapsedMins = Number(s.durationMinutes) || 0;
            onDutyCount++;
            userTotalMins += currElapsedMins;
            const metOnDuty = (currElapsedMins >= targetMins);
            dayRecords.push({
              sessionId: s.sessionId,
              email: s.email,
              fullName: s.fullName,
              employeeCode: s.employeeCode,
              storeId: s.storeId,
              storeName: s.storeName,
              isOvernight: s.isOvernight,
              inDateStr: s.inDateStr,
              outDateStr: s.outDateStr,
              checkInTime: s.checkInTime,
              checkInTimestamp: s.checkInTimestamp,
              checkInPhotoUrl: s.checkInPhotoUrl,
              checkInDistance: s.checkInDistance,
              checkOutTime: "On Duty",
              checkOutTimestamp: "",
              checkOutPhotoUrl: "",
              checkOutDistance: null,
              durationMinutes: currElapsedMins,
              durationFormatted: s.durationFormatted,
              status: "ON_DUTY",
              verificationStatus: s.verificationStatus,
              isNineHourCompleted: metOnDuty,
              shiftGoalStatus: metOnDuty ? "ON_DUTY_9H_MET" : "IN_PROGRESS",
              goalDeltaMinutes: currElapsedMins - targetMins
            });
          } else if (s.status === "INCOMPLETE") {
            incompleteCount++;
            dayRecords.push({
              sessionId: s.sessionId,
              email: s.email,
              fullName: s.fullName,
              employeeCode: s.employeeCode,
              storeId: s.storeId,
              storeName: s.storeName,
              isOvernight: false,
              checkInTime: s.checkInTime,
              checkInTimestamp: s.checkInTimestamp,
              checkInPhotoUrl: s.checkInPhotoUrl,
              checkInDistance: s.checkInDistance,
              checkOutTime: "Missing Check-Out",
              checkOutTimestamp: "",
              checkOutPhotoUrl: "",
              checkOutDistance: null,
              durationMinutes: 0,
              durationFormatted: "Incomplete (Review Required)",
              status: "INCOMPLETE",
              verificationStatus: s.verificationStatus,
              isNineHourCompleted: false,
              shiftGoalStatus: "INCOMPLETE",
              goalDeltaMinutes: -targetMins
            });
          } else {
            dayRecords.push({
              sessionId: s.sessionId,
              email: s.email,
              fullName: s.fullName,
              employeeCode: s.employeeCode,
              storeId: s.storeId,
              storeName: s.storeName,
              isOvernight: false,
              checkInTime: "No Matching In",
              checkInTimestamp: "",
              checkInPhotoUrl: "",
              checkInDistance: null,
              checkOutTime: s.checkOutTime,
              checkOutTimestamp: s.checkOutTimestamp,
              checkOutPhotoUrl: s.checkOutPhotoUrl,
              checkOutDistance: s.checkOutDistance,
              durationMinutes: 0,
              durationFormatted: "--",
              status: "UNMATCHED_CHECKOUT",
              verificationStatus: s.verificationStatus,
              isNineHourCompleted: false,
              shiftGoalStatus: "INCOMPLETE",
              goalDeltaMinutes: -targetMins
            });
          }
        });

        // Propagate cumulative daily total + overtime (>= 570m) across all shifts for this user today
        userDayMinutesMap[uEmail] = userTotalMins;
        const userMetCumulative9h = (userTotalMins >= targetMins);
        const userOtMins = this._calcOvertimeMinutes(userTotalMins);
        const userIsOt = (userOtMins > 0);
        if (userMetCumulative9h) {
          nineHourEmails.add(uEmail);
        }
        if (userIsOt) {
          overtimeEmails.add(uEmail);
          totalDayOvertimeMinutes += userOtMins;
        }
        for (let rIdx = userRecordsStartIdx; rIdx < dayRecords.length; rIdx++) {
          const rec = dayRecords[rIdx];
          rec.userDayMinutes = userTotalMins;
          rec.userDayFormatted = this._formatDuration(userTotalMins);
          rec.isOvertime = userIsOt && (rec.status === "COMPLETED" || rec.status === "ON_DUTY");
          rec.overtimeMinutes = rec.isOvertime ? userOtMins : 0;
          rec.overtimeFormatted = rec.isOvertime ? this._formatDuration(userOtMins) : "0m";
          if (userMetCumulative9h && (rec.status === "COMPLETED" || rec.status === "ON_DUTY")) {
            rec.isNineHourCompleted = true;
            if (rec.status === "COMPLETED") rec.shiftGoalStatus = "MET_9H";
            else if (rec.status === "ON_DUTY") rec.shiftGoalStatus = "ON_DUTY_9H_MET";
          }
        }
      });

      const under9hEmails = new Set();
      for (let rIdx = 0; rIdx < dayRecords.length; rIdx++) {
        const rec = dayRecords[rIdx];
        const uEmail = String(rec.email || "").trim().toLowerCase();
        if (rec.status === "COMPLETED" && !nineHourEmails.has(uEmail)) {
          under9hEmails.add(uEmail);
        }
      }

      // Sort day records
      if (sortKey === 'NAME') {
        dayRecords.sort((a, b) => {
          const nameA = (a.fullName || a.email).toLowerCase();
          const nameB = (b.fullName || b.email).toLowerCase();
          return sortOrder === 'DESC' ? nameB.localeCompare(nameA) : nameA.localeCompare(nameB);
        });
      } else if (sortKey === 'DURATION') {
        dayRecords.sort((a, b) => {
          return sortOrder === 'ASC' ? a.durationMinutes - b.durationMinutes : b.durationMinutes - a.durationMinutes;
        });
      } else {
        // Default TIME (Check-In time)
        dayRecords.sort((a, b) => {
          const tA = a.checkInTimestamp || "";
          const tB = b.checkInTimestamp || "";
          return sortOrder === 'ASC' ? tA.localeCompare(tB) : tB.localeCompare(tA);
        });
      }

      const dObj = new Date(dateStr + "T00:00:00");
      const dateFormatted = !isNaN(dObj.getTime())
        ? (dateStr === todayStr ? "Today · " : "") + Utilities.formatDate(dObj, "Asia/Kolkata", "EEEE, d MMM yyyy")
        : dateStr;

      dateGroups.push({
        dateStr: dateStr,
        dateFormatted: dateFormatted,
        isToday: (dateStr === todayStr),
        kpis: {
          totalPresent: presentEmails.size,
          completedShifts: completedCount,
          completed9hCount: nineHourEmails.size,
          under9hCount: under9hEmails.size,
          overtimeCount: overtimeEmails.size,
          totalOvertimeMinutes: totalDayOvertimeMinutes,
          totalOvertimeFormatted: this._formatDuration(totalDayOvertimeMinutes),
          activeOnDuty: onDutyCount,
          incompleteShifts: incompleteCount,
          flaggedPunches: flaggedCount,
          totalHours: Math.round((totalDayMinutes / 60) * 10) / 10,
          totalDurationFormatted: this._formatDuration(totalDayMinutes)
        },
        records: dayRecords
      });
    });

    return {
      success: true,
      startDate: startDate || "",
      endDate: endDate || "",
      sortKey: sortKey || "DATE",
      sortOrder: sortOrder || "DESC",
      dateGroups: dateGroups,
      totalRecords: filteredLogs.length
    };
  },

  /**
   * Fetches the last N logs for a single user
   */
  getRecentLogsForUser: function(email, limit) {
    const data = this._getRawValues(this.TAB_LOGS);
    if (data.length <= 1) return [];

    const emailNorm = String(email).trim().toLowerCase();
    const results = [];

    for (let i = data.length - 1; i >= 1; i--) {
      if (String(data[i][2]).trim().toLowerCase() === emailNorm) {
        results.push(this._formatLogRow(data[i]));
        if (results.length >= (limit || 5)) break;
      }
    }
    return results;
  },

  /**
   * Hierarchical Scoped Query: Retrieves attendance logs based on caller role
   */
  getScopedAttendanceLogs: function(callerRole, callerStoreId, callerEmail, filterStoreId, limit) {
    const data = this._getRawValues(this.TAB_LOGS);
    if (data.length <= 1) return [];

    const maxLimit = limit || 100;
    const results = [];
    const callerEmailNorm = String(callerEmail).trim().toLowerCase();

    for (let i = data.length - 1; i >= 1; i--) {
      const row = data[i];
      const logStoreId = String(row[5]);
      const logManagerEmail = String(row[7]).trim().toLowerCase();

      let isAllowed = false;

      if (callerRole === "SUPER_ADMIN") {
        if (!filterStoreId || filterStoreId === "ALL" || logStoreId === filterStoreId) {
          isAllowed = true;
        }
      } else if (callerRole === "STORE_ADMIN") {
        if (logManagerEmail === callerEmailNorm || logStoreId === callerStoreId) {
          isAllowed = true;
        }
      }

      if (isAllowed) {
        results.push(this._formatLogRow(row));
        if (results.length >= maxLimit) break;
      }
    }
    return results;
  },

  /**
   * Hierarchical Scoped Query: Retrieves users roster based on caller role
   */
  getScopedUsers: function(callerRole, callerStoreId, callerEmail) {
    const allUsers = this.getAllUsers();
    const users = [];
    const callerEmailNorm = String(callerEmail).trim().toLowerCase();
    const allowedStores = Array.isArray(callerStoreId)
      ? callerStoreId.map(s => String(s).trim().toUpperCase())
      : String(callerStoreId || "").split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

    for (let i = 0; i < allUsers.length; i++) {
      const u = allUsers[i];
      const userRole = String(u.role);
      const userStoreId = String(u.assignedStoreId || "");
      const userManager = String(u.reportingManagerEmail || "").trim().toLowerCase();

      let isAllowed = false;

      if (callerRole === "SUPER_ADMIN") {
        isAllowed = true;
      } else if (callerRole === "REGIONAL_MANAGER") {
        if (allowedStores.includes(userStoreId.toUpperCase()) || userManager === callerEmailNorm) {
          isAllowed = true;
        }
      } else if (callerRole === "STORE_ADMIN") {
        if (userManager === callerEmailNorm || userStoreId === callerStoreId) {
          isAllowed = true;
        }
      }

      if (isAllowed) {
        users.push({
          userId: u.userId,
          email: u.email,
          fullName: u.fullName,
          employeeCode: u.employeeCode,
          role: userRole,
          isValidRole: u.isValidRole,
          regTokensBalance: u.regTokensBalance,
          regTokensCycle: u.regTokensCycle,
          assignedStoreId: userStoreId,
          reportingManagerEmail: u.reportingManagerEmail,
          status: u.status,
          createdAt: u.createdAt,
          lastLoginAt: u.lastLoginAt
        });
      }
    }
    return users;
  },

  /**
   * Computes count of distinct users who have reached >= SHIFT_TARGET_MINUTES (9h)
   * and Overtime (>= OVERTIME_THRESHOLD_MINUTES = 570m) today.
   * optionalStoreId may be a single storeId string or an array of storeIds.
   */
  _computeTodayNineHourStats: function(data, todayStr, optionalStoreId) {
    const yesterdayStr = this._addDaysToDateStr(todayStr, -1);
    const userLogsMap = {};
    const storeList = Array.isArray(optionalStoreId)
      ? optionalStoreId.map(s => String(s || "").trim().toUpperCase()).filter(Boolean)
      : (optionalStoreId ? [String(optionalStoreId).trim().toUpperCase()] : []);

    for (let i = 1; i < data.length; i++) {
      const ts = String(data[i][1] || "");
      const datePart = ts.substring(0, 10);
      if (datePart !== todayStr && datePart !== yesterdayStr) continue;
      if (storeList.length > 0 && !storeList.includes(String(data[i][5] || "").trim().toUpperCase())) continue;

      const email = String(data[i][2] || "").trim().toLowerCase();
      if (!email) continue;
      if (!userLogsMap[email]) userLogsMap[email] = [];
      userLogsMap[email].push(this._formatLogRow(data[i]));
    }

    let completed9hToday = 0;
    let overtimeStaffToday = 0;
    let totalOvertimeMinutesToday = 0;
    const activeOrTodayUsers = new Set();

    Object.keys(userLogsMap).forEach(email => {
      const sessions = this._pairUserLogsChronologically(userLogsMap[email], todayStr);
      const relevant = sessions.filter(s =>
        s.shiftDateStr === todayStr || s.outDateStr === todayStr || s.status === "ON_DUTY"
      );
      if (relevant.length === 0) return;

      let totalMins = 0;
      let countedUser = false;
      relevant.forEach(s => {
        if (s.status === "COMPLETED" || s.status === "ON_DUTY") {
          totalMins += (Number(s.durationMinutes) || 0);
          countedUser = true;
        } else if (s.status === "INCOMPLETE" && s.shiftDateStr === todayStr) {
          countedUser = true;
        }
      });

      if (countedUser) activeOrTodayUsers.add(email);
      if (totalMins >= this.SHIFT_TARGET_MINUTES) {
        completed9hToday++;
      }
      const otMins = this._calcOvertimeMinutes(totalMins);
      if (otMins > 0) {
        overtimeStaffToday++;
        totalOvertimeMinutesToday += otMins;
      }
    });

    const checkedInCount = activeOrTodayUsers.size;
    return {
      completed9hToday: completed9hToday,
      checkedInUsersToday: checkedInCount,
      nineHourRatePercent: checkedInCount > 0 ? Math.round((completed9hToday / checkedInCount) * 100) : 0,
      overtimeStaffToday: overtimeStaffToday,
      totalOvertimeMinutesToday: totalOvertimeMinutesToday,
      totalOvertimeFormattedToday: this._formatDuration(totalOvertimeMinutesToday)
    };
  },

  /**
   * Super Admin Global KPIs Calculation
   */
  getGlobalKpis: function() {
    const activeStores = this.getActiveStores(false);
    const allUsers = this.getAllUsers();

    let totalStoreAdmins = 0;
    let totalStaff = 0;
    let irrelevantRoleCount = 0;

    allUsers.forEach(u => {
      if (u.status === "ACTIVE") {
        if (u.role === "STORE_ADMIN") totalStoreAdmins++;
        else if (u.role === "USER") totalStaff++;
      }
      if (!u.isValidRole || u.role === "EXEMPT") {
        irrelevantRoleCount++;
      }
    });

    // Count today's check-ins & 9h/OT completion
    const data = this._getRawValues(this.TAB_LOGS);
    const todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
    let totalCheckInsToday = 0;

    for (let i = 1; i < data.length; i++) {
      const ts = String(data[i][1]);
      const checkType = String(data[i][8]);
      if (ts.startsWith(todayStr) && checkType === "CHECK_IN") {
        totalCheckInsToday++;
      }
    }

    const nineHourStats = this._computeTodayNineHourStats(data, todayStr, "");

    return {
      totalActiveStores: activeStores.length,
      totalStoreAdmins: totalStoreAdmins,
      totalStaff: totalStaff,
      totalCheckInsToday: totalCheckInsToday,
      completed9hToday: nineHourStats.completed9hToday,
      checkedInUsersToday: nineHourStats.checkedInUsersToday,
      nineHourRatePercent: nineHourStats.nineHourRatePercent,
      overtimeStaffToday: nineHourStats.overtimeStaffToday,
      totalOvertimeMinutesToday: nineHourStats.totalOvertimeMinutesToday,
      totalOvertimeFormattedToday: nineHourStats.totalOvertimeFormattedToday,
      irrelevantRoleCount: irrelevantRoleCount
    };
  },

  /**
   * Store Admin KPIs Calculation (Scoped to single store)
   */
  getStoreKpis: function(storeId) {
    const data = this._getRawValues(this.TAB_LOGS);
    const todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
    const storeNorm = String(storeId || "").trim().toUpperCase();

    let checkedInToday = 0;
    let checkedOutToday = 0;

    for (let i = 1; i < data.length; i++) {
      const ts = String(data[i][1]);
      const rowStoreId = String(data[i][5] || "").trim().toUpperCase();
      const checkType = String(data[i][8]);

      if (rowStoreId === storeNorm && ts.startsWith(todayStr)) {
        if (checkType === "CHECK_IN") checkedInToday++;
        else if (checkType === "CHECK_OUT") checkedOutToday++;
      }
    }

    const allUsers = this.getAllUsers();
    const totalStoreStaff = allUsers.filter(u =>
      String(u.assignedStoreId || "").trim().toUpperCase() === storeNorm &&
      u.status === "ACTIVE" &&
      u.role === "USER"
    ).length;

    const nineHourStats = this._computeTodayNineHourStats(data, todayStr, storeId);

    return {
      checkedInToday: checkedInToday,
      checkedOutToday: checkedOutToday,
      totalStoreStaff: totalStoreStaff,
      completed9hToday: nineHourStats.completed9hToday,
      checkedInUsersToday: nineHourStats.checkedInUsersToday,
      nineHourRatePercent: nineHourStats.nineHourRatePercent,
      overtimeStaffToday: nineHourStats.overtimeStaffToday,
      totalOvertimeMinutesToday: nineHourStats.totalOvertimeMinutesToday,
      totalOvertimeFormattedToday: nineHourStats.totalOvertimeFormattedToday
    };
  },

  /* ========================================================================
     LEAVE REQUESTS (USER SUBMIT; SCOPED ADMIN / RM / SUPER ADMIN REVIEW)
     ======================================================================== */

  submitLeaveRequest: function(user, payload) {
    if (!user || user.role !== "USER") {
      throw new Error("Only ground staff (USER) can submit leave requests.");
    }
    const startDate = String(payload.startDate || "").trim();
    const endDate = String(payload.endDate || startDate).trim();
    const leaveType = String(payload.leaveType || "CASUAL").trim().toUpperCase();
    const reason = String(payload.reason || "").trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      throw new Error("Valid Start Date and End Date (YYYY-MM-DD) are required.");
    }
    if (endDate < startDate) {
      throw new Error("End Date cannot be earlier than Start Date.");
    }
    if (!reason || reason.length < 3) {
      throw new Error("Please provide a brief reason for your leave.");
    }

    const sMs = new Date(startDate + "T00:00:00Z").getTime();
    const eMs = new Date(endDate + "T00:00:00Z").getTime();
    const daysCount = Math.max(1, Math.round((eMs - sMs) / 86400000) + 1);

    const lock = LockService.getScriptLock();
    try { lock.waitLock(10000); } catch (e) {}

    try {
      const sheet = this.getTab(this.TAB_LEAVES);
      const data = sheet.getDataRange().getValues();
      const emailNorm = String(user.email).trim().toLowerCase();

      // Prevent overlapping PENDING or APPROVED leave
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][2] || "").trim().toLowerCase() !== emailNorm) continue;
        const st = String(data[i][12] || "").trim().toUpperCase();
        if (st !== "PENDING" && st !== "APPROVED") continue;
        const exStart = String(data[i][8] || "").trim();
        const exEnd = String(data[i][9] || "").trim();
        if (startDate <= exEnd && endDate >= exStart) {
          throw new Error("Overlapping leave request already exists (" + exStart + " to " + exEnd + ").");
        }
      }

      const store = this.getStoreById(user.assignedStoreId);
      const storeId = store ? store.storeId : (user.assignedStoreId || "");
      const storeName = store ? store.storeName : storeId;
      const leaveId = "LVE-" + Utilities.getUuid().slice(0, 8).toUpperCase();
      const timestamp = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd'T'HH:mm:ssXXX");

      sheet.appendRow([
        leaveId,
        timestamp,
        emailNorm,
        user.fullName || "",
        user.employeeCode || "",
        storeId,
        storeName,
        leaveType,
        startDate,
        endDate,
        daysCount,
        reason,
        "PENDING",
        "",
        "",
        ""
      ]);

      this._invalidateMemTab(this.TAB_LEAVES);
      this.bumpSyncVersion();
      return { success: true, leaveId: leaveId, daysCount: daysCount };
    } finally {
      lock.releaseLock();
    }
  },

  cancelLeaveRequest: function(leaveId, callerEmail) {
    const emailNorm = String(callerEmail || "").trim().toLowerCase();
    const lock = LockService.getScriptLock();
    try { lock.waitLock(10000); } catch (e) {}

    try {
      const sheet = this.getTab(this.TAB_LEAVES);
      const data = sheet.getDataRange().getValues();
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][0] || "").trim() === String(leaveId).trim()) {
          if (String(data[i][2] || "").trim().toLowerCase() !== emailNorm) {
            throw new Error("You can only cancel your own leave requests.");
          }
          if (String(data[i][12] || "").trim().toUpperCase() !== "PENDING") {
            throw new Error("Only PENDING leave requests can be cancelled.");
          }
          sheet.getRange(i + 1, 13).setValue("CANCELLED");
          this._invalidateMemTab(this.TAB_LEAVES);
          this.bumpSyncVersion();
          return { success: true, leaveId: leaveId };
        }
      }
      throw new Error("Leave request not found.");
    } finally {
      lock.releaseLock();
    }
  },

  reviewLeaveRequest: function(leaveId, decision, reviewNote, reviewerUser, scopedStoreIds) {
    const dec = String(decision || "").trim().toUpperCase();
    if (dec !== "APPROVED" && dec !== "REJECTED") {
      throw new Error("Invalid leave decision. Use APPROVED or REJECTED.");
    }
    const reviewerRole = String(reviewerUser.role || "").trim().toUpperCase();
    if (reviewerRole !== "SUPER_ADMIN" && reviewerRole !== "STORE_ADMIN" && reviewerRole !== "REGIONAL_MANAGER") {
      throw new Error("Unauthorized to review leave requests.");
    }

    const allowedStores = Array.isArray(scopedStoreIds)
      ? scopedStoreIds.map(s => String(s).trim().toUpperCase())
      : (scopedStoreIds ? [String(scopedStoreIds).trim().toUpperCase()] : []);

    const lock = LockService.getScriptLock();
    try { lock.waitLock(10000); } catch (e) {}

    try {
      const sheet = this.getTab(this.TAB_LEAVES);
      const data = sheet.getDataRange().getValues();
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][0] || "").trim() === String(leaveId).trim()) {
          const curStatus = String(data[i][12] || "").trim().toUpperCase();
          if (curStatus !== "PENDING") {
            throw new Error("Leave request has already been " + curStatus + ".");
          }
          const reqStoreId = String(data[i][5] || "").trim().toUpperCase();
          if (reviewerRole !== "SUPER_ADMIN" && !allowedStores.includes(reqStoreId)) {
            throw new Error("Access Denied: Leave request is outside your assigned store/cluster.");
          }
          const reviewedAt = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd'T'HH:mm:ssXXX");
          sheet.getRange(i + 1, 13).setValue(dec);
          sheet.getRange(i + 1, 14).setValue(String(reviewerUser.email).trim().toLowerCase());
          sheet.getRange(i + 1, 15).setValue(reviewedAt);
          sheet.getRange(i + 1, 16).setValue(String(reviewNote || "").trim());
          this._invalidateMemTab(this.TAB_LEAVES);
          this.bumpSyncVersion();
          return { success: true, leaveId: leaveId, status: dec };
        }
      }
      throw new Error("Leave request not found.");
    } finally {
      lock.releaseLock();
    }
  },

  getLeaveRequests: function(callerRole, callerStoreIds, callerEmail) {
    const data = this._getRawValues(this.TAB_LEAVES);
    if (!data || data.length <= 1) return [];

    const emailNorm = String(callerEmail || "").trim().toLowerCase();
    const allowedStores = Array.isArray(callerStoreIds)
      ? callerStoreIds.map(s => String(s).trim().toUpperCase())
      : String(callerStoreIds || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean);

    const results = [];
    for (let i = data.length - 1; i >= 1; i--) {
      const r = data[i];
      if (!r[0]) continue;
      const reqEmail = String(r[2] || "").trim().toLowerCase();
      const reqStoreId = String(r[5] || "").trim().toUpperCase();

      let allowed = false;
      if (callerRole === "SUPER_ADMIN") allowed = true;
      else if (callerRole === "REGIONAL_MANAGER" || callerRole === "STORE_ADMIN") {
        allowed = allowedStores.includes(reqStoreId);
      } else {
        allowed = (reqEmail === emailNorm);
      }

      if (allowed) {
        results.push({
          leaveId: r[0],
          timestamp: r[1],
          email: r[2],
          fullName: r[3],
          employeeCode: r[4],
          storeId: r[5],
          storeName: r[6],
          leaveType: r[7],
          startDate: String(r[8] || "").substring(0, 10),
          endDate: String(r[9] || "").substring(0, 10),
          daysCount: Number(r[10]) || 1,
          reason: r[11],
          status: r[12] || "PENDING",
          reviewedBy: r[13] || "",
          reviewedAt: r[14] || "",
          reviewNote: r[15] || ""
        });
      }
    }
    return results;
  },

  /* ========================================================================
     REGULARISATION REQUESTS (10 TOKENS/MONTH FOR USER; SUPER ADMIN ONLY APPROVAL)
     ======================================================================== */

  _parseTimeToMinutes: function(hhmm) {
    const m = String(hhmm || "").trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  },

  submitRegularisationRequest: function(user, payload) {
    if (!user || user.role !== "USER") {
      throw new Error("Only ground staff (USER) can raise regularisation requests.");
    }

    const targetDate = String(payload.targetDate || "").trim();
    const issueType = String(payload.issueType || "MISSED_CHECK_OUT").trim().toUpperCase();
    const reqIn = String(payload.requestedInTime || "").trim();
    const reqOut = String(payload.requestedOutTime || "").trim();
    const reason = String(payload.reason || "").trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
      throw new Error("Valid Target Date (YYYY-MM-DD) is required.");
    }
    if (!reqIn && !reqOut) {
      throw new Error("Please specify at least Check-In Time or Check-Out Time.");
    }
    if (!reason || reason.length < 3) {
      throw new Error("Please describe the regularisation issue.");
    }

    let calcDuration = 0;
    if (reqIn && reqOut) {
      const inM = this._parseTimeToMinutes(reqIn);
      const outM = this._parseTimeToMinutes(reqOut);
      if (inM === null || outM === null) {
        throw new Error("Invalid time format. Use HH:MM (24-hour).");
      }
      calcDuration = (outM >= inM) ? (outM - inM) : ((1440 - inM) + outM);
    }

    const lock = LockService.getScriptLock();
    try { lock.waitLock(10000); } catch (e) {}

    try {
      this._invalidateUsersCache();
      const freshUser = this.findUserByEmail(user.email);
      if (!freshUser || freshUser.role !== "USER") {
        throw new Error("User record not eligible for regularisation.");
      }

      const currentCycle = this._getCurrentMonthCycle();
      const currentBal = (freshUser.rawTokensCycle !== currentCycle || freshUser.regTokensBalance === "" || freshUser.regTokensBalance === null)
        ? this.MONTHLY_REG_TOKENS
        : Math.max(0, Number(freshUser.regTokensBalance) || 0);

      if (currentBal < 1) {
        throw new Error("No regularisation tokens remaining for " + currentCycle + " (0 / " + this.MONTHLY_REG_TOKENS + ").");
      }

      const nextBalance = currentBal - 1;
      const usersSheet = this.getTab(this.TAB_USERS);
      usersSheet.getRange(freshUser.rowIndex, 11).setValue(nextBalance);
      usersSheet.getRange(freshUser.rowIndex, 12).setValue(currentCycle);
      this._invalidateUsersCache();

      const store = this.getStoreById(freshUser.assignedStoreId);
      const storeId = store ? store.storeId : (freshUser.assignedStoreId || "");
      const storeName = store ? store.storeName : storeId;
      const regId = "REG-" + Utilities.getUuid().slice(0, 8).toUpperCase();
      const timestamp = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd'T'HH:mm:ssXXX");

      const regSheet = this.getTab(this.TAB_REGULARISATIONS);
      regSheet.appendRow([
        regId,
        timestamp,
        String(freshUser.email).trim().toLowerCase(),
        freshUser.fullName || "",
        freshUser.employeeCode || "",
        storeId,
        storeName,
        targetDate,
        issueType,
        reqIn,
        reqOut,
        calcDuration,
        1,
        reason,
        "PENDING",
        "",
        "",
        "",
        ""
      ]);

      this._invalidateMemTab(this.TAB_REGULARISATIONS);
      this.bumpSyncVersion();
      return {
        success: true,
        regId: regId,
        remainingTokens: nextBalance,
        cycle: currentCycle
      };
    } finally {
      lock.releaseLock();
    }
  },

  reviewRegularisationRequest: function(regId, decision, reviewNote, reviewerUser) {
    if (!reviewerUser || String(reviewerUser.role || "").trim().toUpperCase() !== "SUPER_ADMIN") {
      throw new Error("Access Denied: Only Super Admin can approve or reject regularisation requests.");
    }
    const dec = String(decision || "").trim().toUpperCase();
    if (dec !== "APPROVED" && dec !== "REJECTED") {
      throw new Error("Invalid decision. Use APPROVED or REJECTED.");
    }

    const lock = LockService.getScriptLock();
    try { lock.waitLock(15000); } catch (e) {}

    try {
      const regSheet = this.getTab(this.TAB_REGULARISATIONS);
      const data = regSheet.getDataRange().getValues();
      let targetRow = -1;
      let req = null;

      for (let i = 1; i < data.length; i++) {
        if (String(data[i][0] || "").trim() === String(regId).trim()) {
          targetRow = i + 1;
          req = data[i];
          break;
        }
      }
      if (!req) throw new Error("Regularisation request not found.");

      const curStatus = String(req[14] || "").trim().toUpperCase();
      if (curStatus !== "PENDING") {
        throw new Error("Regularisation request has already been " + curStatus + ".");
      }

      const reviewedAt = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd'T'HH:mm:ssXXX");
      let linkedLogId = "";

      if (dec === "APPROVED") {
        const reqEmail = String(req[2] || "").trim().toLowerCase();
        const reqName = req[3] || "";
        const reqCode = req[4] || "";
        const reqStoreId = req[5] || "";
        const reqStoreName = req[6] || "";
        const targetDate = String(req[7] || "").substring(0, 10);
        const reqIn = String(req[9] || "").trim();
        const reqOut = String(req[10] || "").trim();
        const targetUser = this.findUserByEmail(reqEmail);
        const mgrEmail = targetUser ? (targetUser.reportingManagerEmail || "") : "";

        const logsSheet = this.getTab(this.TAB_LOGS);
        const sesId = "SES-REG-" + Utilities.getUuid().slice(0, 6).toUpperCase();
        const padTime = function(t) {
          const p = String(t).split(":");
          return (p[0].length === 1 ? "0" + p[0] : p[0]) + ":" + (p[1] || "00") + ":00+05:30";
        };

        if (reqIn && reqOut) {
          const inM = this._parseTimeToMinutes(reqIn) || 0;
          const outM = this._parseTimeToMinutes(reqOut) || 0;
          const isOvernight = (outM < inM);
          const outDateStr = isOvernight ? this._addDaysToDateStr(targetDate, 1) : targetDate;
          const dur = !isOvernight ? (outM - inM) : ((1440 - inM) + outM);
          const inLogId = "LOG-REG-" + Utilities.getUuid().slice(0, 8).toUpperCase();
          const outLogId = "LOG-REG-" + Utilities.getUuid().slice(0, 8).toUpperCase();
          const shift9h = (dur >= this.SHIFT_TARGET_MINUTES) ? "MET_9H" : "UNDER_9H";

          logsSheet.appendRow([
            inLogId, targetDate + "T" + padTime(reqIn), reqEmail, reqName, reqCode,
            reqStoreId, reqStoreName, mgrEmail, "CHECK_IN", "", "", 0, 0,
            "REGULARISED", "", "REGULARISED_BY_SUPER_ADMIN", sesId, "", ""
          ]);
          logsSheet.appendRow([
            outLogId, outDateStr + "T" + padTime(reqOut), reqEmail, reqName, reqCode,
            reqStoreId, reqStoreName, mgrEmail, "CHECK_OUT", "", "", 0, 0,
            "REGULARISED", "", "REGULARISED_BY_SUPER_ADMIN", sesId, dur, shift9h
          ]);
          linkedLogId = outLogId;
        } else if (reqOut) {
          // Close existing open CHECK_IN on targetDate or previous day (overnight)
          const logsData = logsSheet.getDataRange().getValues();
          const prevDateStr = this._addDaysToDateStr(targetDate, -1);
          let openInTs = "";
          let openSes = sesId;
          for (let j = logsData.length - 1; j >= 1; j--) {
            const rowDate = String(logsData[j][1] || "").substring(0, 10);
            if (String(logsData[j][2] || "").trim().toLowerCase() === reqEmail &&
                (rowDate === targetDate || rowDate === prevDateStr)) {
              if (String(logsData[j][8] || "") === "CHECK_IN") {
                openInTs = String(logsData[j][1] || "");
                openSes = logsData[j][16] || sesId;
                break;
              } else if (String(logsData[j][8] || "") === "CHECK_OUT") {
                break;
              }
            }
          }
          let outDateStr = targetDate;
          if (openInTs) {
            const openInDate = String(openInTs).substring(0, 10);
            const openInTimePart = String(openInTs).substring(11, 16);
            const openInM = this._parseTimeToMinutes(openInTimePart);
            const reqOutM = this._parseTimeToMinutes(reqOut);
            if (openInDate === targetDate && openInM !== null && reqOutM !== null && reqOutM < openInM) {
              outDateStr = this._addDaysToDateStr(targetDate, 1);
            }
          }
          const outTs = outDateStr + "T" + padTime(reqOut);
          let dur = 0;
          if (openInTs) {
            dur = Math.max(0, Math.round((new Date(outTs).getTime() - new Date(openInTs).getTime()) / 60000));
          }
          const outLogId = "LOG-REG-" + Utilities.getUuid().slice(0, 8).toUpperCase();
          const shift9h = (dur >= this.SHIFT_TARGET_MINUTES) ? "MET_9H" : "UNDER_9H";
          logsSheet.appendRow([
            outLogId, outTs, reqEmail, reqName, reqCode,
            reqStoreId, reqStoreName, mgrEmail, "CHECK_OUT", "", "", 0, 0,
            "REGULARISED", "", "REGULARISED_BY_SUPER_ADMIN", openSes, dur, shift9h
          ]);
          linkedLogId = outLogId;
        } else if (reqIn) {
          const inLogId = "LOG-REG-" + Utilities.getUuid().slice(0, 8).toUpperCase();
          logsSheet.appendRow([
            inLogId, targetDate + "T" + padTime(reqIn), reqEmail, reqName, reqCode,
            reqStoreId, reqStoreName, mgrEmail, "CHECK_IN", "", "", 0, 0,
            "REGULARISED", "", "REGULARISED_BY_SUPER_ADMIN", sesId, "", ""
          ]);
          linkedLogId = inLogId;
        }
        this._invalidateMemTab(this.TAB_LOGS);
      }

      regSheet.getRange(targetRow, 15).setValue(dec);
      regSheet.getRange(targetRow, 16).setValue(String(reviewerUser.email).trim().toLowerCase());
      regSheet.getRange(targetRow, 17).setValue(reviewedAt);
      regSheet.getRange(targetRow, 18).setValue(String(reviewNote || "").trim());
      if (linkedLogId) {
        regSheet.getRange(targetRow, 19).setValue(linkedLogId);
      }

      this._invalidateMemTab(this.TAB_REGULARISATIONS);
      this.bumpSyncVersion();
      return { success: true, regId: regId, status: dec, linkedLogId: linkedLogId };
    } finally {
      lock.releaseLock();
    }
  },

  getRegularisationRequests: function(callerRole, callerStoreIds, callerEmail) {
    const data = this._getRawValues(this.TAB_REGULARISATIONS);
    if (!data || data.length <= 1) return [];

    const emailNorm = String(callerEmail || "").trim().toLowerCase();
    const allowedStores = Array.isArray(callerStoreIds)
      ? callerStoreIds.map(s => String(s).trim().toUpperCase())
      : String(callerStoreIds || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean);

    const results = [];
    for (let i = data.length - 1; i >= 1; i--) {
      const r = data[i];
      if (!r[0]) continue;
      const reqEmail = String(r[2] || "").trim().toLowerCase();
      const reqStoreId = String(r[5] || "").trim().toUpperCase();

      let allowed = false;
      if (callerRole === "SUPER_ADMIN") allowed = true;
      else if (callerRole === "REGIONAL_MANAGER" || callerRole === "STORE_ADMIN") {
        allowed = allowedStores.includes(reqStoreId);
      } else {
        allowed = (reqEmail === emailNorm);
      }

      if (allowed) {
        results.push({
          regId: r[0],
          timestamp: r[1],
          email: r[2],
          fullName: r[3],
          employeeCode: r[4],
          storeId: r[5],
          storeName: r[6],
          targetDate: String(r[7] || "").substring(0, 10),
          issueType: r[8],
          requestedInTime: r[9] || "",
          requestedOutTime: r[10] || "",
          calculatedDurationMinutes: Number(r[11]) || 0,
          tokensUsed: Number(r[12]) || 1,
          reason: r[13],
          status: r[14] || "PENDING",
          reviewedBy: r[15] || "",
          reviewedAt: r[16] || "",
          reviewNote: r[17] || "",
          linkedLogId: r[18] || ""
        });
      }
    }
    return results;
  },

  _formatTimeOnly: function(isoOrDateStr) {
    if (!isoOrDateStr) return "--:--";
    const d = new Date(isoOrDateStr);
    if (isNaN(d.getTime())) return String(isoOrDateStr);
    return Utilities.formatDate(d, "Asia/Kolkata", "hh:mm a");
  },

  _formatDuration: function(minutes) {
    if (minutes === null || minutes === undefined || isNaN(minutes) || minutes < 0) return "--";
    const hrs = Math.floor(minutes / 60);
    const mins = minutes % 60;
    if (hrs === 0) return mins + "m";
    return hrs + "h " + (mins < 10 ? "0" : "") + mins + "m";
  },

  _formatLogRow: function(r) {
    return {
      logId: r[0],
      timestamp: r[1],
      email: r[2],
      fullName: r[3],
      employeeCode: r[4],
      storeId: r[5],
      storeName: r[6],
      reportingManagerEmail: r[7],
      checkType: r[8],
      userLat: r[9],
      userLng: r[10],
      distanceMeters: r[11],
      accuracyMeters: r[12],
      deviceType: r[13],
      selfieDriveUrl: r[14],
      verificationStatus: r[15],
      sessionId: r[16] || "",
      workDurationMinutes: (r[17] !== undefined && r[17] !== "" && r[17] !== null) ? Number(r[17]) : null,
      shift9hStatus: r[18] || ""
    };
  }
};
