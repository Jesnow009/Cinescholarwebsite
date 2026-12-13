// Two-Way Cloud Sync Engine for CineScholar Website <-> Cineflow App (Firebase Project: cineflow-e0095)
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/12.0.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  setPersistence,
  browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/12.0.0/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  getDocs,
  setDoc,
  deleteDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/12.0.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyBxws5-IWY-9fkmDoif1Is7xoBz9udH1Vs",
  authDomain: "cineflow-e0095.firebaseapp.com",
  projectId: "cineflow-e0095",
  storageBucket: "cineflow-e0095.firebasestorage.app",
  messagingSenderId: "755403909144",
  appId: "1:755403909144:web:82ae49ecb946e725df7b6d"
};

const WATCHLOG_COLLECTION = "proxima_cinescholar_watchlog";

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

setPersistence(auth, browserLocalPersistence).catch((err) => {
  console.warn("[CineSync] Auth persistence warning:", err);
});

// ---- Canonical Film Key & Bridge Index ----
function makeCanonicalKey(film, craftKey, personId, idx) {
  const raw = String(film?.id || "").trim();
  const base = raw || `${film?.title || "film"}-${film?.year || ""}`;
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  return slug || `${craftKey}-${personId}-${idx}`;
}

function buildFilmLookup() {
  const webIdToMeta = new Map();
  const canonicalToWebIds = new Map();
  const data = typeof window.FILMS_DATA !== "undefined" ? window.FILMS_DATA : null;
  if (!data) return { webIdToMeta, canonicalToWebIds };

  const registerWebId = (wId, meta) => {
    if (!wId) return;
    if (!webIdToMeta.has(wId)) webIdToMeta.set(wId, meta);
    if (!canonicalToWebIds.has(meta.canonicalKey)) {
      canonicalToWebIds.set(meta.canonicalKey, new Set([meta.canonicalKey]));
    }
    canonicalToWebIds.get(meta.canonicalKey).add(wId);
  };

  ["director", "editor", "cinematographer"].forEach((craftKey) => {
    const path = data[craftKey];
    if (!path) return;
    const listKey =
      craftKey === "director" ? "directors" : craftKey === "editor" ? "editors" : "cinematographers";
    (path[listKey] || []).forEach((person) => {
      (person.mustWatch || []).forEach((film, idx) => {
        const canonicalKey = makeCanonicalKey(film, craftKey, person.id, idx);
        const meta = { canonicalKey, film, craftKey, person };
        const mId = (film.title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const cleanSlug = mId.replace(/^-+|-+$/g, "");
        registerWebId(mId, meta);
        registerWebId(cleanSlug, meta);
        if (film.id) registerWebId(String(film.id).trim().toLowerCase(), meta);
        registerWebId(canonicalKey, meta);
      });
    });
  });

  ["writer", "sound"].forEach((craftKey) => {
    const path = data[craftKey];
    if (!path || !Array.isArray(path.films)) return;
    path.films.forEach((film, idx) => {
      const canonicalKey = makeCanonicalKey(film, craftKey, "craft", idx);
      const meta = { canonicalKey, film, craftKey, person: null };
      if (film.id) registerWebId(String(film.id).trim(), meta);
      const mId = (film.title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
      registerWebId(mId, meta);
      registerWebId(canonicalKey, meta);
    });
  });

  return { webIdToMeta, canonicalToWebIds };
}

function toIsoDate(rawDate) {
  if (!rawDate) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
      now.getDate()
    ).padStart(2, "0")}`;
  }
  const s = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return toIsoDate(null);
}

function toWebDate(rawDate) {
  if (!rawDate) return "";
  const s = String(rawDate).trim();
  if (/^\d{2}-\d{2}-\d{4}$/.test(s)) return s;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return s;
}

function mapSourceToWebsite(source, craftKey) {
  if (source === "Direction Curriculum" || source === "Editing Curriculum" || source === "Cinematography Curriculum") {
    return source;
  }
  if (source === "DIRECTION" || source === "EDITING" || source === "CINEMATOGRAPHY") return source;
  if (craftKey === "editor") return "Editing Curriculum";
  if (craftKey === "cinematographer") return "Cinematography Curriculum";
  return source || "Direction Curriculum";
}

// ---- Sync State ----
let currentUser = null;
let unsubscribeSnapshot = null;
let syncPhase = "idle"; // 'idle' | 'syncing' | 'synced' | 'error'
let cloudCount = 0;
let lookup = buildFilmLookup();

function getSyncedKeysStorageKey(uid) {
  return `cine_synced_keys_${uid}`;
}

function loadSyncedSet(uid) {
  try {
    return new Set(JSON.parse(localStorage.getItem(getSyncedKeysStorageKey(uid)) || "[]"));
  } catch {
    return new Set();
  }
}

function saveSyncedSet(uid, setObj) {
  localStorage.setItem(getSyncedKeysStorageKey(uid), JSON.stringify(Array.from(setObj)));
}

function resolveCanonicalForWebId(rawId) {
  if (!lookup.webIdToMeta.size) lookup = buildFilmLookup();
  const str = String(rawId || "").trim();
  if (!str) return null;
  const meta =
    lookup.webIdToMeta.get(str) ||
    lookup.webIdToMeta.get(str.toLowerCase()) ||
    lookup.webIdToMeta.get(str.toLowerCase().replace(/^-+|-+$/g, ""));
  if (meta) return meta;
  const fallbackKey = str.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!fallbackKey) return null;
  return { canonicalKey: fallbackKey, film: null, craftKey: "director", person: null };
}

function getBridgeState() {
  return window.__CineAppBridge?.getState?.() || {
    watchedFilms: JSON.parse(localStorage.getItem("cine_watched_films") || "[]"),
    watchedSources: JSON.parse(localStorage.getItem("cine_watched_sources") || "{}"),
    watchedDates: JSON.parse(localStorage.getItem("cine_watched_dates") || "{}"),
    filmNotes: JSON.parse(localStorage.getItem("cine_film_notes") || "{}")
  };
}

function persistAndRefreshFromSync() {
  const bridge = window.__CineAppBridge;
  if (bridge && typeof bridge.applySyncedStorage === "function") {
    bridge.applySyncedStorage();
  }
}

function removeWebIdsForCanonical(canonicalKey, st) {
  const candidates = lookup.canonicalToWebIds.get(canonicalKey) || new Set([canonicalKey]);
  const arr = st.watchedFilms || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const id = arr[i];
    if (id === canonicalKey || candidates.has(id)) {
      arr.splice(i, 1);
      delete st.watchedDates[id];
      delete st.watchedSources[id];
    }
  }
}

function applyCloudEntryToLocal(entry, st) {
  if (!entry || !entry.id) return;
  const canonicalKey = entry.id;
  if (!lookup.canonicalToWebIds.size) lookup = buildFilmLookup();

  const webIds = lookup.canonicalToWebIds.get(canonicalKey);
  // Prefer the exact website slug (`movie.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")`) if available
  let targetWebId = entry.websiteId || canonicalKey;
  if (webIds && webIds.size > 0) {
    // Pick the title-slug style match (matches app.js lines 783/950/1498)
    for (const candidate of webIds) {
      if (candidate !== canonicalKey) {
        targetWebId = candidate;
        break;
      }
    }
  }

  if (!st.watchedFilms.includes(targetWebId)) {
    st.watchedFilms.push(targetWebId);
  }
  if (entry.watchedDate) {
    st.watchedDates[targetWebId] = toWebDate(entry.watchedDate);
  }
  if (entry.source || entry.craft) {
    st.watchedSources[targetWebId] = mapSourceToWebsite(entry.source, entry.craft);
  }
  if (entry.note && String(entry.note).trim() !== "") {
    st.filmNotes[targetWebId] = entry.note;
    if (entry.filmId) st.filmNotes[entry.filmId] = entry.note;
  }
}

function buildCloudPayloadFromLocal(webId, meta, st) {
  const film = meta?.film;
  const person = meta?.person;
  const craftKey = meta?.craftKey || "director";
  const canonicalKey = meta.canonicalKey;
  const rawDate = st.watchedDates?.[webId];
  const rawSource = st.watchedSources?.[webId];
  const rawNote =
    st.filmNotes?.[webId] ||
    (film?.id ? st.filmNotes?.[film.id] : "") ||
    (person?.id ? st.filmNotes?.[person.id] : "") ||
    "";

  // Map website source strings into clean Cineflow labels when default
  let cleanSource = rawSource || "CineScholar Website";
  if (cleanSource === "Direction Curriculum" || cleanSource === "Editing Curriculum" || cleanSource === "Cinematography Curriculum") {
    cleanSource = "CineScholar Website";
  }

  return {
    id: canonicalKey,
    websiteId: webId,
    filmTitle: film?.title || webId,
    year: film?.year || "",
    poster: film?.poster || "",
    craft: craftKey,
    masterId: person?.id || "",
    masterName: person?.name || "",
    region: person?.region || "",
    watchedDate: toIsoDate(rawDate),
    source: cleanSource,
    note: String(rawNote || "").trim(),
    updatedAt: new Date().toISOString()
  };
}

async function performInitialMergeAndSubscribe(user) {
  if (!user) return;
  syncPhase = "syncing";
  renderSyncUI();

  lookup = buildFilmLookup();
  const uid = user.uid;
  const colRef = collection(db, "users", uid, WATCHLOG_COLLECTION);
  const syncedSet = loadSyncedSet(uid);

  try {
    const snap = await getDocs(colRef);
    const cloudMap = new Map();
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (data && (data.id || docSnap.id)) {
        const key = data.id || docSnap.id;
        cloudMap.set(key, { ...data, id: key });
      }
    });

    const st = getBridgeState();
    const localWatchedCopy = [...(st.watchedFilms || [])];
    const uploadPromises = [];
    const nextSyncedSet = new Set();

    // 1. Reconcile local items against Firestore
    for (const webId of localWatchedCopy) {
      const meta = resolveCanonicalForWebId(webId);
      if (!meta) continue;
      const cKey = meta.canonicalKey;

      if (!cloudMap.has(cKey)) {
        if (syncedSet.has(cKey)) {
          // Was previously synced, now gone from cloud -> unmarked in Cineflow app
          removeWebIdsForCanonical(cKey, st);
        } else {
          // Exists locally from BEFORE sync login or offline -> upload to Firestore!
          const payload = buildCloudPayloadFromLocal(webId, meta, st);
          cloudMap.set(cKey, payload);
          uploadPromises.push(setDoc(doc(db, "users", uid, WATCHLOG_COLLECTION, cKey), payload));
        }
      }
    }

    if (uploadPromises.length > 0) {
      await Promise.all(uploadPromises);
    }

    // 2. Apply all Cloud entries back to Website localStorage/state
    cloudMap.forEach((entry, cKey) => {
      applyCloudEntryToLocal(entry, st);
      nextSyncedSet.add(cKey);
    });

    saveSyncedSet(uid, nextSyncedSet);
    localStorage.setItem("cine_watched_films", JSON.stringify(st.watchedFilms));
    localStorage.setItem("cine_watched_sources", JSON.stringify(st.watchedSources));
    localStorage.setItem("cine_watched_dates", JSON.stringify(st.watchedDates));
    localStorage.setItem("cine_film_notes", JSON.stringify(st.filmNotes));

    cloudCount = cloudMap.size;
    syncPhase = "synced";
    persistAndRefreshFromSync();
    renderSyncUI();

    // 3. Attach real-time onSnapshot listener for live two-way sync
    if (unsubscribeSnapshot) unsubscribeSnapshot();
    unsubscribeSnapshot = onSnapshot(colRef, (liveSnap) => {
      const liveMap = new Map();
      liveSnap.forEach((docSnap) => {
        const data = docSnap.data();
        const key = data?.id || docSnap.id;
        if (key) liveMap.set(key, { ...data, id: key });
      });

      const currentState = getBridgeState();
      const prevSynced = loadSyncedSet(uid);
      const updatedSynced = new Set();

      // Remove items that were previously synced but deleted from another device
      prevSynced.forEach((oldKey) => {
        if (!liveMap.has(oldKey)) {
          removeWebIdsForCanonical(oldKey, currentState);
        }
      });

      // Add/update all current cloud items
      liveMap.forEach((entry, cKey) => {
        applyCloudEntryToLocal(entry, currentState);
        updatedSynced.add(cKey);
      });

      saveSyncedSet(uid, updatedSynced);
      localStorage.setItem("cine_watched_films", JSON.stringify(currentState.watchedFilms));
      localStorage.setItem("cine_watched_sources", JSON.stringify(currentState.watchedSources));
      localStorage.setItem("cine_watched_dates", JSON.stringify(currentState.watchedDates));
      localStorage.setItem("cine_film_notes", JSON.stringify(currentState.filmNotes));

      cloudCount = liveMap.size;
      syncPhase = "synced";
      persistAndRefreshFromSync();
      renderSyncUI();
    });
  } catch (err) {
    console.error("[CineSync] Sync failed:", err);
    syncPhase = "error";
    renderSyncUI(err.message);
  }
}

// ---- Outbound Hooks (Website -> Firestore) ----
async function onLocalWatchChange(webId, isNowWatched) {
  if (!currentUser || !webId) return;
  const meta = resolveCanonicalForWebId(webId);
  if (!meta) return;

  const uid = currentUser.uid;
  const cKey = meta.canonicalKey;
  const syncedSet = loadSyncedSet(uid);

  try {
    if (isNowWatched) {
      const st = getBridgeState();
      const payload = buildCloudPayloadFromLocal(webId, meta, st);
      syncedSet.add(cKey);
      saveSyncedSet(uid, syncedSet);
      await setDoc(doc(db, "users", uid, WATCHLOG_COLLECTION, cKey), payload);
    } else {
      syncedSet.delete(cKey);
      saveSyncedSet(uid, syncedSet);
      await deleteDoc(doc(db, "users", uid, WATCHLOG_COLLECTION, cKey));
    }
  } catch (err) {
    console.error("[CineSync] Watch toggle upload error:", err);
  }
}

async function onLocalNoteChange(noteKey, noteText) {
  if (!currentUser || !noteKey) return;
  const meta = resolveCanonicalForWebId(noteKey);
  if (!meta) return;

  const st = getBridgeState();
  const cKey = meta.canonicalKey;
  const isWatched = (st.watchedFilms || []).some((id) => {
    const m = resolveCanonicalForWebId(id);
    return m && m.canonicalKey === cKey;
  });
  if (!isWatched) return;

  try {
    const payload = buildCloudPayloadFromLocal(noteKey, meta, {
      ...st,
      filmNotes: { ...(st.filmNotes || {}), [noteKey]: noteText }
    });
    await setDoc(doc(db, "users", currentUser.uid, WATCHLOG_COLLECTION, cKey), payload, { merge: true });
  } catch (err) {
    console.error("[CineSync] Note sync error:", err);
  }
}

// ---- Sync UI (Header Pill + Auth Modal) ----
function injectSyncUI() {
  const headerNav = document.getElementById("headerNav");
  if (!headerNav || document.getElementById("cineSyncHeaderBtn")) return;

  const btn = document.createElement("button");
  btn.id = "cineSyncHeaderBtn";
  btn.type = "button";
  btn.className = "cine-sync-nav-btn";
  btn.title = "Sync Watch Log with Cineflow App";
  btn.addEventListener("click", openSyncModal);

  const mobileToggle = document.getElementById("mobileMenuBtn");
  if (mobileToggle) {
    headerNav.insertBefore(btn, mobileToggle);
  } else {
    headerNav.appendChild(btn);
  }

  // Modal markup
  const modal = document.createElement("div");
  modal.id = "cineSyncModal";
  modal.className = "cine-sync-modal";
  modal.innerHTML = `
    <div class="cine-sync-modal-card" role="dialog" aria-modal="true" aria-labelledby="cineSyncModalTitle">
      <div class="cine-sync-modal-head">
        <div>
          <span class="cine-sync-kicker">Cineflow Cloud Bridge</span>
          <h3 id="cineSyncModalTitle">Two-Way Watch Log Sync</h3>
        </div>
        <button type="button" class="cine-sync-close" id="cineSyncCloseBtn" aria-label="Close">
          <i class="ri-close-line"></i>
        </button>
      </div>
      <div id="cineSyncModalBody" class="cine-sync-modal-body"></div>
    </div>
  `;
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeSyncModal();
  });
  document.body.appendChild(modal);
  document.getElementById("cineSyncCloseBtn").addEventListener("click", closeSyncModal);

  renderSyncUI();
}

function openSyncModal() {
  const modal = document.getElementById("cineSyncModal");
  if (!modal) return;
  modal.classList.add("open");
  renderSyncUI();
}

function closeSyncModal() {
  const modal = document.getElementById("cineSyncModal");
  if (modal) modal.classList.remove("open");
}

function renderSyncUI(errorMessage = "") {
  const headerBtn = document.getElementById("cineSyncHeaderBtn");
  if (headerBtn) {
    if (!currentUser) {
      headerBtn.className = "cine-sync-nav-btn";
      headerBtn.innerHTML = `<i class="ri-cloud-line"></i><span>Sync App</span>`;
    } else if (syncPhase === "syncing") {
      headerBtn.className = "cine-sync-nav-btn syncing";
      headerBtn.innerHTML = `<i class="ri-loader-4-line cine-spin"></i><span>Syncing</span>`;
    } else if (syncPhase === "error") {
      headerBtn.className = "cine-sync-nav-btn error";
      headerBtn.innerHTML = `<i class="ri-error-warning-line"></i><span>Sync Error</span>`;
    } else {
      headerBtn.className = "cine-sync-nav-btn connected";
      headerBtn.innerHTML = `<i class="ri-checkbox-circle-fill"></i><span>Synced (${cloudCount})</span>`;
    }
  }

  // Optional banner inside watch-log.html header if user hasn't signed in yet
  const notebookPanel = document.querySelector(".notebook-panel");
  if (notebookPanel) {
    let banner = document.getElementById("cineWatchLogSyncBanner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "cineWatchLogSyncBanner";
      banner.className = "cine-watchlog-sync-banner";
      const header = notebookPanel.querySelector(".notebook-header");
      if (header && header.parentNode) {
        header.parentNode.insertBefore(banner, header.nextSibling);
      }
    }
    if (!currentUser) {
      banner.innerHTML = `
        <div class="cine-banner-left">
          <i class="ri-refresh-line"></i>
          <div>
            <strong>Sync with Cineflow Mobile &amp; Desktop App</strong>
            <span>Sign in once with your Cineflow account to merge existing watched films and keep both apps synced live.</span>
          </div>
        </div>
        <button type="button" class="btn-primary cine-banner-btn" id="cineBannerConnectBtn">Connect Account</button>
      `;
      banner.querySelector("#cineBannerConnectBtn")?.addEventListener("click", openSyncModal);
    } else {
      banner.innerHTML = `
        <div class="cine-banner-left synced">
          <i class="ri-checkbox-circle-fill"></i>
          <div>
            <strong>Live Two-Way Sync Active</strong>
            <span>Connected as ${currentUser.email} · ${cloudCount} film(s) synced in real time with Cineflow.</span>
          </div>
        </div>
        <button type="button" class="cine-banner-outline-btn" id="cineBannerManageBtn">Manage Sync</button>
      `;
      banner.querySelector("#cineBannerManageBtn")?.addEventListener("click", openSyncModal);
    }
  }

  const body = document.getElementById("cineSyncModalBody");
  if (!body) return;

  if (!currentUser) {
    body.innerHTML = `
      <p class="cine-sync-desc">
        Sign in with the <strong>same email &amp; password</strong> you use in the Cineflow app.
        All films you already marked in this browser will upload automatically and stay synced both ways.
      </p>
      <form id="cineSyncLoginForm" class="cine-sync-form">
        <label class="cine-sync-field">
          <span>Cineflow Email</span>
          <input type="email" id="cineSyncEmail" required placeholder="you@example.com" autocomplete="email" />
        </label>
        <label class="cine-sync-field">
          <span>Password</span>
          <input type="password" id="cineSyncPassword" required placeholder="••••••••" autocomplete="current-password" />
        </label>
        ${errorMessage ? `<div class="cine-sync-err">${errorMessage}</div>` : ""}
        <button type="submit" class="btn-primary cine-sync-submit" id="cineSyncSubmitBtn">
          Connect &amp; Sync Two-Way
        </button>
      </form>
    `;

    const form = document.getElementById("cineSyncLoginForm");
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = document.getElementById("cineSyncEmail").value.trim();
      const password = document.getElementById("cineSyncPassword").value;
      const submitBtn = document.getElementById("cineSyncSubmitBtn");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Connecting...";
      }
      try {
        await signInWithEmailAndPassword(auth, email, password);
      } catch (err) {
        renderSyncUI(err.message || "Sign-in failed. Check your email and password.");
      }
    });
  } else {
    body.innerHTML = `
      <div class="cine-sync-account-card">
        <div class="cine-sync-status-dot"></div>
        <div style="flex:1; min-width:0;">
          <div class="cine-sync-email">${currentUser.email}</div>
          <div class="cine-sync-meta">Live two-way sync active · ${cloudCount} film(s) in Cloud</div>
        </div>
      </div>
      <p class="cine-sync-desc">
        Marking or unmarking any film here or inside the Cineflow app updates both places automatically in real time.
      </p>
      ${errorMessage ? `<div class="cine-sync-err">${errorMessage}</div>` : ""}
      <div class="cine-sync-actions">
        <button type="button" class="cine-banner-outline-btn" id="cineForceResyncBtn">
          <i class="ri-refresh-line"></i> Sync Now
        </button>
        <button type="button" class="cine-sync-logout-btn" id="cineSyncLogoutBtn">
          <i class="ri-logout-box-r-line"></i> Disconnect
        </button>
      </div>
    `;

    document.getElementById("cineForceResyncBtn")?.addEventListener("click", () => {
      performInitialMergeAndSubscribe(currentUser);
    });
    document.getElementById("cineSyncLogoutBtn")?.addEventListener("click", async () => {
      if (unsubscribeSnapshot) {
        unsubscribeSnapshot();
        unsubscribeSnapshot = null;
      }
      await signOut(auth);
      currentUser = null;
      syncPhase = "idle";
      cloudCount = 0;
      renderSyncUI();
    });
  }
}

// ---- Auth Lifecycle ----
onAuthStateChanged(auth, (user) => {
  if (unsubscribeSnapshot) {
    unsubscribeSnapshot();
    unsubscribeSnapshot = null;
  }
  currentUser = user;
  if (user) {
    performInitialMergeAndSubscribe(user);
  } else {
    syncPhase = "idle";
    cloudCount = 0;
    renderSyncUI();
  }
});

// Expose outbound hooks for app.js
window.__CineSync = {
  onLocalWatchChange,
  onLocalNoteChange,
  openSyncModal,
  isConnected: () => Boolean(currentUser)
};

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", injectSyncUI);
} else {
  injectSyncUI();
}
