/* SGH ICU - backend module (Firebase Auth + Firestore).
 *
 * Owned by the backend workstream. The app loads it after the Firebase compat
 * SDK and talks to the server only through window.SGH.
 *
 * Identity: Firebase Auth email + password. A seeded account "hod" is the
 * Auth user hod@sgh-icu.firebaseapp.com. The demo password is two characters,
 * which Firebase refuses, so the typed password is salted before it leaves the
 * device (see fbPassword). Nothing else about the login changes for the user.
 *
 * Rules are the real permission boundary (see firestore.rules). This module
 * mirrors them: it never offers a screen data the rules would refuse.
 *
 * Listeners: every subscribe() returns its own unsubscribe and the caller is
 * expected to call it when the screen closes. Nothing here polls.
 */
(function () {
  "use strict";

  var CONFIG = {
    apiKey: "AIzaSyDwwM3B14MIpSqLzarNFptVWn16wM9YoyE",
    authDomain: "sgh-icu.firebaseapp.com",
    projectId: "sgh-icu",
    storageBucket: "sgh-icu.firebasestorage.app",
    messagingSenderId: "101668822797",
    appId: "1:101668822797:web:035b8bbf24d6f8d0491a44"
  };

  var EMAIL_DOMAIN = "@sgh-icu.firebaseapp.com";
  var PASS_SALT = "sgh-icu::";
  var UNITS = ["ICU1", "ICU2", "ICU3", "HDU"];
  var ROOM_SEED = ["physicians", "nursing", "RT", "pharmacy", "الجدول"];
  var ROOM_ROLES = {
    "physicians": ["hod", "admin"],
    "nursing": ["nursing_sup", "head_nurse", "charge_nurse", "staff_nurse"],
    "RT": ["resp_therapy"],
    "pharmacy": ["pharmacy"],
    "الجدول": null
  };
  // The append-only clinical sections (model.md). Every one of them is a
  // subcollection of the patient document, never a field on it.
  var SECTIONS = ["info", "vitals", "lines", "labs", "imaging", "pharmacy", "physio",
                  "diet", "resp_therapy", "ams", "notes", "update", "endorse"];
  // Patient-document keys the screens still hand to patients.save() that are
  // clinical. They are refused there and must go through clinical.append().
  var CLINICAL_KEYS = ["vitals", "info", "endorse", "lines", "labs", "imaging",
                       "pharmacy", "physio", "diet", "resp_therapy", "ams", "notes", "tabLog"];

  if (!window.firebase || !window.firebase.initializeApp) {
    console.error("SGH: Firebase SDK is not loaded - backend disabled");
    window.SGH = { ready: Promise.reject(new Error("firebase sdk missing")), available: false };
    return;
  }
  if (!firebase.apps.length) firebase.initializeApp(CONFIG);
  var auth = firebase.auth();
  var db = firebase.firestore();

  // Offline cache so a dropped connection does not blank the app.
  try {
    db.enablePersistence({ synchronizeTabs: true }).catch(function () {});
  } catch (e) {}

  var state = { uid: null, profile: null };

  function fbPassword(pwd) { return PASS_SALT + String(pwd == null ? "" : pwd); }
  function emailFor(username) { return String(username || "").trim().toLowerCase() + EMAIL_DOMAIN; }
  function nowIso() { return new Date().toISOString(); }
  function serverTs() { return firebase.firestore.FieldValue.serverTimestamp(); }

  function accountFromProfile(uid, profile) {
    // Shape the app's existing account object so screens keep working.
    return {
      id: uid,
      uid: uid,
      name: profile.name || profile.username || uid,
      username: profile.username || "",
      role: profile.role || "staff_nurse",
      title: profile.title || "",
      duties: profile.duties || "",
      units: profile.units || [],
      perms: profile.perms || null,
      color: profile.color || null,
      active: profile.active !== false
    };
  }

  function loadProfile(uid) {
    return db.collection("users").doc(uid).get().then(function (snap) {
      if (!snap.exists) throw new Error("no profile for " + uid);
      var prof = snap.data() || {};
      // v0.20.3: a member deactivated from the Team screen cannot use the app
      if (prof.active === false) {
        var err = new Error("account-deactivated");
        err.code = "account-deactivated";
        try { auth.signOut(); } catch (e) {}
        throw err;
      }
      state.profile = prof;
      state.uid = uid;
      return { uid: uid, profile: prof, account: accountFromProfile(uid, prof) };
    });
  }

  // ---- auth -------------------------------------------------------------

  var ready = new Promise(function (resolve) {
    var first = true;
    auth.onAuthStateChanged(function (user) {
      if (!user) {
        state.uid = null; state.profile = null;
        if (first) { first = false; resolve(null); }
        return;
      }
      loadProfile(user.uid).then(function (me) {
        if (first) { first = false; resolve(me); }
      }).catch(function (err) {
        console.warn("SGH: signed in but no profile -", err.message);
        if (first) { first = false; resolve(null); }
      });
    });
  });

  function signIn(username, password) {
    var email = emailFor(username);
    return auth.signInWithEmailAndPassword(email, fbPassword(password))
      .then(function (cred) { return loadProfile(cred.user.uid); })
      .catch(function (err) {
        // A seeded account that has never signed in has no Auth user yet:
        // create it with the same password, then read the profile the backend
        // already provisioned for it.
        var code = err && err.code;
        if (code === "auth/user-not-found" || code === "auth/invalid-credential" || code === "auth/invalid-login-credentials") {
          return auth.createUserWithEmailAndPassword(email, fbPassword(password))
            .then(function (cred) { return loadProfile(cred.user.uid); });
        }
        throw err;
      });
  }

  function signOut() { state.uid = null; state.profile = null; return auth.signOut(); }

  // ---- generic helpers --------------------------------------------------

  function sub(ref, cb, onError) {
    return ref.onSnapshot(function (snap) {
      var rows = [];
      snap.forEach(function (d) { rows.push(Object.assign({ id: d.id }, d.data())); });
      cb(rows, snap);
    }, function (err) { console.warn("SGH listen:", err.code || err.message); if (onError) onError(err); });
  }

  // ---- users ------------------------------------------------------------

  var users = {
    list: function () { return db.collection("users").get().then(function (s) {
      var out = []; s.forEach(function (d) { out.push(Object.assign({ id: d.id, uid: d.id }, d.data())); }); return out;
    }); },
    // v0.20.3: every row carries uid. Rows used to carry only id, so a screen that
    // wrote to row.uid wrote to a fresh auto-id document instead of the member.
    subscribe: function (cb) { return sub(db.collection("users"), function (rows, snap) {
      cb(rows.map(function (r) { return Object.assign({ uid: r.id }, r); }), snap);
    }); },
    update: function (uid, patch) { return db.collection("users").doc(uid).set(patch, { merge: true }); },
    remove: function (uid) { return db.collection("users").doc(uid).delete(); }
  };

  // ---- invites ----------------------------------------------------------
  // A member added from the Team screen who has never signed in has no Auth
  // user and no profile yet. The invite is the record of what the admin chose
  // (role, units, sections); the profile is created from it on first sign-in,
  // so nothing has to be created server-side by hand.
  function inviteId(username) { return String(username || "").trim().toLowerCase(); }
  var invites = {
    subscribe: function (cb) { return sub(db.collection("invites"), cb); },
    get: function (username) {
      if (!inviteId(username)) return Promise.resolve(null);
      return db.collection("invites").doc(inviteId(username)).get().then(function (s) {
        return s.exists ? Object.assign({ id: s.id }, s.data()) : null;
      });
    },
    set: function (username, payload) {
      if (!inviteId(username)) return Promise.reject(new Error("username required"));
      return db.collection("invites").doc(inviteId(username)).set(payload, { merge: true });
    },
    remove: function (username) {
      if (!inviteId(username)) return Promise.reject(new Error("username required"));
      return db.collection("invites").doc(inviteId(username)).delete();
    }
  };

  // ---- meetings ---------------------------------------------------------

  var meetings = {
    subscribe: function (cb) {
      return sub(db.collection("meetings").orderBy("startAt", "desc").limit(100), cb);
    },
    create: function (m) {
      var uid = state.uid;
      if (!uid) return Promise.reject(new Error("not signed in"));
      var attendees = (m.attendees || []).slice();
      if (attendees.indexOf(uid) < 0) attendees.push(uid);   // creator is always an attendee
      var doc = {
        title: m.title || "",
        agenda: m.agenda || "",
        startAt: m.startAt || nowIso(),
        endAt: m.endAt || null,
        place: m.place || "",
        roomCode: m.roomCode || "",
        attendees: attendees,
        createdBy: uid,
        createdAt: serverTs(),
        updatedAt: serverTs()
      };
      return db.collection("meetings").add(doc).then(function (ref) {
        var others = attendees.filter(function (a) { return a !== uid; });
        return Promise.all(others.map(function (a) {
          return notifications.send(a, { type: "meeting_invite", title: doc.title, meetingId: ref.id,
            text: "Added to a meeting", link: "meeting:" + ref.id });
        })).then(function () { return ref.id; });
      });
    },
    update: function (id, patch) {
      patch.updatedAt = serverTs();
      return db.collection("meetings").doc(id).set(patch, { merge: true });
    },
    remove: function (id) { return db.collection("meetings").doc(id).delete(); },
    chatSubscribe: function (id, cb) {
      return sub(db.collection("meetings").doc(id).collection("chat").orderBy("ts").limit(200), cb);
    },
    chatSend: function (id, text) {
      return db.collection("meetings").doc(id).collection("chat").add({
        text: String(text || ""), author: state.uid, authorName: (state.profile || {}).name || "",
        ts: serverTs(), at: nowIso()
      });
    }
  };

  // ---- rooms ------------------------------------------------------------

  var rooms = {
    // Only the rooms this user belongs to (rules allow exactly that query).
    subscribe: function (cb) {
      if (!state.uid) return function () {};
      return sub(db.collection("rooms").where("members", "array-contains", state.uid), cb);
    },
    messagesSubscribe: function (roomId, cb) {
      return sub(db.collection("rooms").doc(roomId).collection("messages").orderBy("ts").limitToLast(200), cb);
    },
    send: function (roomId, text) {
      return db.collection("rooms").doc(roomId).collection("messages").add({
        text: String(text || ""), author: state.uid, authorName: (state.profile || {}).name || "",
        ts: serverTs(), at: nowIso()
      });
    },
    create: function (name, memberUids) {
      return db.collection("rooms").add({
        name: String(name || ""), members: memberUids || [], createdBy: state.uid, createdAt: serverTs()
      });
    },
    addMember: function (roomId, uid) {
      return db.collection("rooms").doc(roomId).update({ members: firebase.firestore.FieldValue.arrayUnion(uid) });
    },
    // One-time helper: the five permanent rooms DECISIONS.md names, with the
    // roles each one is for. Membership is what the rules read, so a room is
    // only as private as its member list: the physicians room is hod and admin,
    // and a staff nurse is not in it. Idempotent - an existing room keeps its
    // members. null = every active account (the ward schedule).
    seed: function () {
      return users.list().then(function (list) {
        var active = list.filter(function (u) { return u.active !== false; });
        return db.collection("rooms").get().then(function (snap) {
          var have = {};
          snap.forEach(function (d) { have[d.data().name] = d.id; });
          return Promise.all(ROOM_SEED.map(function (name) {
            if (have[name]) return null;
            var roles = ROOM_ROLES[name];
            var members = active.filter(function (u) {
              // admins are in every room: they administer membership and the
              // rules already let them read any room.
              return roles === null || u.role === "hod" || u.role === "admin" ||
                     roles.indexOf(u.role) >= 0;
            }).map(function (u) { return u.uid || u.id; });
            return rooms.create(name, members);
          }));
        });
      });
    }
  };

  // ---- notifications ----------------------------------------------------

  var notifications = {
    subscribe: function (cb) {
      if (!state.uid) return function () {};
      return sub(db.collection("notifications").doc(state.uid).collection("items")
        .orderBy("ts", "desc").limit(100), cb);
    },
    send: function (uid, n) {
      if (!uid || uid === state.uid && n.type !== "self") { /* allow self notes too */ }
      return db.collection("notifications").doc(uid).collection("items").add({
        type: n.type || "info",
        title: n.title || "",
        text: n.text || "",
        link: n.link || "",
        meetingId: n.meetingId || null,
        from: state.uid,
        read: false,
        ts: serverTs(),
        at: nowIso()
      });
    },
    markRead: function (id) {
      return db.collection("notifications").doc(state.uid).collection("items").doc(id).update({ read: true });
    },
    markAllRead: function () {
      return db.collection("notifications").doc(state.uid).collection("items")
        .where("read", "==", false).get().then(function (s) {
          var batch = db.batch();
          s.forEach(function (d) { batch.update(d.ref, { read: true }); });
          return batch.commit();
        });
    }
  };

  // ---- patients ---------------------------------------------------------

  var patients = {
    // Rules scope reads to the caller's units, so the query must say so.
    subscribe: function (unitsList, cb) {
      var u = (unitsList && unitsList.length ? unitsList : UNITS);
      return sub(db.collection("patients").where("unit", "in", u.slice(0, 10)), cb);
    },
    // Identity only. Clinical blocks that used to ride along on the patient
    // object are refused here - they belong in clinical.append() as their own
    // records - and the caller gets the list back so nothing is dropped quietly.
    save: function (patient) {
      if (!patient || !patient.id) return Promise.reject(new Error("patient id required"));
      var doc = {}, ignored = [];
      Object.keys(patient).forEach(function (k) {
        if (k === "id") return;
        if (CLINICAL_KEYS.indexOf(k) >= 0) { ignored.push(k); return; }
        doc[k] = patient[k];
      });
      doc.updatedAt = serverTs();
      doc.updatedBy = state.uid;
      if (ignored.length) {
        console.warn("SGH: patients.save refused clinical sections - use SGH.clinical.append():", ignored.join(", "));
      }
      return db.collection("patients").doc(patient.id).set(doc, { merge: true })
        .then(function () { return { id: patient.id, ignored: ignored }; });
    },
    create: function (patient) {
      var doc = Object.assign({}, patient);
      delete doc.id;
      doc.createdBy = state.uid;
      doc.createdAt = serverTs();
      doc.updatedAt = serverTs();
      return db.collection("patients").add(doc).then(function (ref) { return ref.id; });
    },
    // v0.18.4: the clinical rules resolve a patient's unit from this document,
    // so it has to exist before anyone saves a section. A genuine create: the
    // document is read first and only written when it is absent. Identity keys
    // are written once, at create, and only by a caller allowed to write them.
    ensure: function (patient, opts) {
      if (!patient || !patient.id) return Promise.reject(new Error("patient id required"));
      var withIdentity = !!(opts && opts.identity);
      var ref = db.collection("patients").doc(patient.id);
      // A missing patient document is refused to a non-admin rather than
      // returned as "not found", so a failed read is not proof of absence.
      // The create is therefore attempted on a refused read and on a read that
      // says the document is absent; an existing document refuses the create,
      // which is exactly the outcome we want.
      function create() {
        var doc = { unit: patient.unit || "" };
        if (withIdentity) {
          ["name", "mrn", "bedId", "admitDate", "age", "gender"].forEach(function (k) {
            if (patient[k] !== undefined && patient[k] !== null && patient[k] !== "") doc[k] = patient[k];
          });
        }
        doc.createdBy = state.uid;
        doc.createdAt = serverTs();
        doc.updatedAt = serverTs();
        return ref.set(doc).then(function () { return { id: patient.id, created: true, identity: withIdentity }; })
          .catch(function (err) {
            if (String(err && err.code) === "permission-denied") return { id: patient.id, created: false, refusedCreate: true };
            throw err;
          });
      }
      return ref.get().then(function (snap) {
        if (snap.exists) return { id: patient.id, created: false };
        return create();
      }).catch(function (err) {
        if (String(err && err.code) === "permission-denied") return create();
        throw err;
      });
    },
    // Discharge is a status change, never a delete: deleting the parent would
    // orphan every clinical entry underneath it.
    setStatus: function (id, status) {
      if (!id) return Promise.reject(new Error("patient id required"));
      return db.collection("patients").doc(id).update({ status: status, updatedAt: serverTs(), updatedBy: state.uid });
    },
    remove: function (id) { return db.collection("patients").doc(id).delete(); }
  };

  // ---- push tokens ------------------------------------------------------
  // One document per device token under the signed-in user, so a sender can
  // target every device that user signed in on. Never written for anyone else.
  var push = {
    saveToken: function (uid, token, platform) {
      if (!uid || !token) return Promise.reject(new Error("uid and token required"));
      return db.collection("users").doc(uid).collection("pushTokens").doc(token).set({
        token: token,
        platform: platform || "android",
        updatedAt: serverTs(),
        uid: uid
      }, { merge: true }).then(function () { return { token: token }; });
    },
    removeToken: function (uid, token) {
      if (!uid || !token) return Promise.reject(new Error("uid and token required"));
      return db.collection("users").doc(uid).collection("pushTokens").doc(token).delete();
    }
  };

  // ---- clinical (append-only, model.md) ---------------------------------
  //
  // Nothing clinical is ever overwritten. A save is a new document; a
  // correction is a new document that names the one it replaces. The audit
  // entry is written in the same batch, so a chart can never carry a reading
  // whose change went unlogged.

  function clinicalCol(patientId, section) {
    if (SECTIONS.indexOf(section) < 0) throw new Error("unknown clinical section: " + section);
    return db.collection("patients").doc(patientId).collection(section);
  }
  function auditCol(patientId) {
    return db.collection("audit").doc(patientId).collection("entries");
  }
  function actorName() {
    var p = state.profile || {};
    return p.name || p.username || "";
  }

  var clinical = {
    SECTIONS: SECTIONS,

    // The open section: newest 50 records, live. Enough for the current record
    // and the chain of corrections behind it.
    subscribe: function (patientId, section, cb, onError, since) {
      var q = clinicalCol(patientId, section);
      // v0.20.6: a chart boundary. Rows written before this patient card existed are
      // never read into it, so a new patient can never inherit an older chart.
      if (since) { try { q = q.where("ts", ">=", since); } catch (e) {} }
      return sub(q.orderBy("ts", "desc").limit(50), cb, onError);
    },

    // v0.20.6: what sits under a bed. Used to refuse a delete that would orphan a
    // chart, and to show a chart that has no patient card. Read only.
    scan: function (patientId, sections) {
      var out = {};
      var list = sections || SECTIONS;
      return Promise.all(list.map(function (s) {
        return clinicalCol(patientId, s).orderBy("ts", "desc").limit(50).get().then(function (snap) {
          if (!snap.size) return;
          out[s] = {
            count: snap.size,
            capped: snap.size >= 50,
            newest: snap.docs[0].data() || {},
            oldest: snap.docs[snap.size - 1].data() || {}
          };
        }).catch(function () {});
      })).then(function () { return out; });
    },

    get: function (patientId, section, entryId) {
      return clinicalCol(patientId, section).doc(entryId).get().then(function (s) {
        if (!s.exists) throw new Error("no entry " + entryId);
        return Object.assign({ id: s.id }, s.data());
      });
    },

    // One batch: the record, its audit entry, and - when superseding - the
    // old record's supersededBy. Either all three land or none do.
    append: function (patientId, section, values, opts) {
      var uid = state.uid;
      if (!uid) return Promise.reject(new Error("not signed in"));
      opts = opts || {};
      var supersedes = opts.supersedes || null;
      var entryRef = clinicalCol(patientId, section).doc();
      var auditRef = auditCol(patientId).doc();
      var entry = {
        ts: serverTs(),
        at: nowIso(),
        author: uid,
        authorName: actorName(),
        values: values || {},
        supersedes: supersedes,
        supersededBy: null,
        note: String(opts.note == null ? "" : opts.note)
      };
      var batch = db.batch();
      batch.set(entryRef, entry);
      batch.set(auditRef, {
        at: entry.at,
        actor: uid,
        actorName: entry.authorName,
        action: supersedes ? "supersede" : "create",
        section: section,
        entryId: entryRef.id,
        supersedes: supersedes,
        fields: Object.keys(entry.values).sort(),   // names only, never values
        before: null,
        after: null
      });
      if (supersedes) {
        batch.update(clinicalCol(patientId, section).doc(supersedes), { supersededBy: entryRef.id });
      }
      return batch.commit().then(function () {
        return { id: entryRef.id, section: section, patientId: patientId, supersedes: supersedes };
      });
    },

    audit: {
      subscribe: function (patientId, cb, onError) {
        return sub(auditCol(patientId).orderBy("at", "desc").limit(100), cb, onError);
      }
    }
  };

  window.SGH = {
    available: true,
    config: CONFIG,
    ready: ready,
    auth: {
      signIn: signIn,
      signOut: signOut,
      current: function () { return { uid: state.uid, profile: state.profile,
        account: state.uid && state.profile ? accountFromProfile(state.uid, state.profile) : null }; },
      onChange: function (cb) { return auth.onAuthStateChanged(cb); },
      resetPassword: function (username) { return auth.sendPasswordResetEmail(emailFor(username)); },
      // The member's own password, changed from Settings. The current one is
      // required, so a borrowed phone cannot change it.
      changePassword: function (currentPwd, nextPwd) {
        var u = auth.currentUser;
        if (!u) return Promise.reject(new Error("not signed in"));
        var cred = firebase.auth.EmailAuthProvider.credential(u.email, fbPassword(currentPwd));
        return u.reauthenticateWithCredential(cred).then(function () { return u.updatePassword(fbPassword(nextPwd)); });
      },
      // First sign-in for an invited member: the Auth user exists now, so the
      // profile is created from the invite the admin wrote.
      claimInvite: function (username) {
        // The Auth user exists by now (signIn created it); the profile does not,
        // so state.uid is still empty. Read the uid from Auth, not from state.
        var u = auth.currentUser;
        if (!u) return Promise.resolve(null);
        return invites.get(username).then(function (inv) {
          if (!inv) return null;
          var profile = {
            username: inv.username, name: inv.name || inv.username, role: inv.role || "staff_nurse",
            title: inv.title || "", units: inv.units || [], perms: inv.perms || null,
            color: inv.color || null, duties: inv.duties || "", active: true,
            createdBy: inv.createdBy || "", createdAt: nowIso()
          };
          return db.collection("users").doc(u.uid).set(profile).then(function () {
            state.uid = u.uid; state.profile = profile;
            invites.remove(username).catch(function () {});
            return { uid: u.uid, profile: profile, account: accountFromProfile(u.uid, profile) };
          });
        });
      }
    },
    users: users,
    invites: invites,
    meetings: meetings,
    rooms: rooms,
    notifications: notifications,
    patients: patients,
    push: push,
    clinical: clinical,
    units: UNITS,
    // one-off admin bootstrap, callable from the console: SGH.bootstrap()
    bootstrap: function () { return rooms.seed(); }
  };
})();
