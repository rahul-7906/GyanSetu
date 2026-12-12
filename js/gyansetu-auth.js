/**
 * GyanSetu Centralized Authentication & Persistence Engine
 * 
 * Provides production-grade auth handling with:
 * - Supabase Authentication (signInWithPassword, signUp, getSession, signOut)
 * - Email-confirmation-aware Supabase authentication
 * - Explicit handling of Supabase authentication errors
 * - Persistent local cache + automatic Supabase profiles & ledger sync
 * - Diagnostic health checks for Supabase connectivity
 */

(function (window) {
  'use strict';

  // 1. Helper to generate compliant RFC4122 v4 UUIDs
  function generateUUID() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      try { return crypto.randomUUID(); } catch (e) {}
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  // 2. Resolve Supabase Client safely
  function getSupabaseClient() {
  return window.sbClient || null;
}

  var STORAGE_KEYS = {
    ACTIVE_USER: 'gyansetu_active_user',
    ACTIVE_PROFILE: 'gyansetu_active_profile',
    REGISTERED_ACCOUNTS: 'gyansetu_local_accounts',
    DEMO_MODE: 'gyansetu_demo_mode'
  };
    // Remove previously stored plaintext passwords while preserving profile caches.
  try {
    var storedAccounts = JSON.parse(
      localStorage.getItem(STORAGE_KEYS.REGISTERED_ACCOUNTS) || '{}'
    );

    Object.keys(storedAccounts).forEach(function (email) {
      if (storedAccounts[email]) {
        delete storedAccounts[email].password;
      }
    });

    localStorage.setItem(
      STORAGE_KEYS.REGISTERED_ACCOUNTS,
      JSON.stringify(storedAccounts)
    );
  } catch (e) {
    console.warn('[GyanSetuAuth] Password cleanup warning:', e);
  }

  var GyanSetuAuth = {
    /**
     * Check current connection to Supabase REST and Auth endpoints
     */
    async checkConnection() {
      var sb = getSupabaseClient();
      var url = (typeof SUPABASE_URL !== 'undefined') ? SUPABASE_URL : 'https://gqscoexipgfkdnscivwh.supabase.co';
      if (!sb) return { connected: false, message: 'Supabase JS SDK not loaded.' };

      try {
        var start = Date.now();
        var { data, error } = await sb.from('profiles').select('id').limit(1);
        var latency = Date.now() - start;

        if (error) {
          // If error is table not found or permission, the endpoint is still reachable
          return {
            connected: true,
            latency: latency,
            url: url,
            warning: error.message
          };
        }
        return {
          connected: true,
          latency: latency,
          url: url,
          status: 'ONLINE'
        };
      } catch (err) {
        return {
          connected: false,
          url: url,
          error: err.message || 'Network unreachable'
        };
      }
    },

          /**
       * Return the current user only when a valid Supabase session exists.
       * LocalStorage is used for display caching, never as authentication.
       */
      async getCurrentUser() {
        var sb = await (window.supabaseReady || Promise.resolve(getSupabaseClient()));

        if (!sb || !sb.auth) return null;

        try {
          var { data, error } = await sb.auth.getSession();

          if (error || !data || !data.session || !data.session.user) {
            return null;
          }

          var sbUser = data.session.user;
          var profile = await this.fetchProfile(sbUser.id);

          if (!profile) {
            console.error('[GyanSetuAuth] Authenticated user has no database profile.');

            return {
              user: sbUser,
              profile: null,
              source: 'supabase',
              incomplete: true
            };
          }

          if (window.GyanSetuCurriculum) {
            profile.study_track = window.GyanSetuCurriculum.inferTrack(
              profile.study_track || profile.department
            );
          }

          this.cacheActiveUser(sbUser, profile);

          return {
            user: sbUser,
            profile: profile,
            source: 'supabase'
          };

        } catch (e) {
          console.error('[GyanSetuAuth] getCurrentUser failed:', e);
          return null;
        }
      },

    /**
     * Cache active user and profile into localStorage
     */
    cacheActiveUser(user, profile) {
      try {
        sessionStorage.removeItem(STORAGE_KEYS.DEMO_MODE);
        if (user) localStorage.setItem(STORAGE_KEYS.ACTIVE_USER, JSON.stringify(user));
        if (profile) localStorage.setItem(STORAGE_KEYS.ACTIVE_PROFILE, JSON.stringify(profile));
      } catch (e) {}
    },

    /**
     * Update profile details used by matching, peer discovery, and leaderboard scopes.
     */
    async updateProfile(userId, updates) {
      if (!userId || !updates || typeof updates !== 'object') {
        return { success: false, error: 'Invalid profile update.' };
      }

var allowed = ['full_name', 'department', 'year', 'country', 'state', 'city', 'college', 'bio', 'availability', 'study_track'];
      var clean = {};
      allowed.forEach(function (key) {
        if (updates[key] != null) clean[key] = String(updates[key]).trim();
      });
      if (!clean.full_name) return { success: false, error: 'Full name is required.' };

      clean.updated_at = new Date().toISOString();
      var remoteError = null;
      var sb = getSupabaseClient();
      if (sb) {
        try {
          var result = await sb.from('profiles').update(clean).eq('id', userId);
          remoteError = result.error || null;
        } catch (e) {
          remoteError = e;
        }
      }

      try {
        var active = JSON.parse(localStorage.getItem(STORAGE_KEYS.ACTIVE_PROFILE) || 'null');
        if (active && active.id === userId) {
          Object.assign(active, clean);
          localStorage.setItem(STORAGE_KEYS.ACTIVE_PROFILE, JSON.stringify(active));
        }

        var accounts = JSON.parse(localStorage.getItem(STORAGE_KEYS.REGISTERED_ACCOUNTS) || '{}');
        Object.keys(accounts).forEach(function (email) {
          if (accounts[email]?.profile?.id === userId) Object.assign(accounts[email].profile, clean);
        });
        localStorage.setItem(STORAGE_KEYS.REGISTERED_ACCOUNTS, JSON.stringify(accounts));
      } catch (e) {
        return { success: false, error: 'Could not save local profile details.' };
      }

      if (remoteError) console.warn('[GyanSetuAuth] Profile update sync warning:', remoteError);
      window.dispatchEvent(new CustomEvent('gyansetu:profile-updated', { detail: { userId, updates: clean } }));
      return { success: true, profile: clean, remoteSynced: !remoteError };
    },

    /**
     * Fetch profile row from Supabase
     */
    async fetchProfile(userId) {
      var sb = getSupabaseClient();
      if (!sb || !userId) return null;
      try {
        var { data, error } = await sb.from('profiles').select('*').eq('id', userId).maybeSingle();
        if (!error && data) return data;
      } catch (e) {}
      return null;
    },

    /**
     * Save or upsert profile into Supabase (Adaptive to table columns)
     */
    async saveProfileToSupabase(profile) {
      var sb = getSupabaseClient();
      if (!sb || !profile) return false;
      try {
        var { error } = await sb.from('profiles').upsert(profile, { onConflict: 'id' });
        if (!error) return true;
        console.warn('[GyanSetuAuth] Profile upsert warning:', error.message);

        // If error is due to missing columns in Postgres schema:
        // Gracefully retry with standard core columns
        if (error.message && (error.message.includes('column') || error.message.includes('schema cache'))) {
          var trimmed = {
            id: profile.id,
            full_name: profile.full_name || 'Campus Student',
            department: profile.department || 'General'
          };
          if (profile.email) trimmed.email = profile.email;
          if (profile.role) trimmed.role = profile.role;
          if (profile.study_track) trimmed.study_track = profile.study_track;
          if (profile.credits != null) trimmed.credits = profile.credits;

          var res2 = await sb.from('profiles').upsert(trimmed, { onConflict: 'id' });
          if (!res2.error) return true;

          // Minimal fallback: id, full_name, department
          var res3 = await sb.from('profiles').upsert({
            id: profile.id,
            full_name: profile.full_name || 'Campus Student',
            department: profile.department || 'General'
          }, { onConflict: 'id' });
          if (!res3.error) return true;
        }
      } catch (e) {
        console.warn('[GyanSetuAuth] Profile save error:', e);
      }
      return false;
    },

    /**
     * Record initial welcome bonus transaction
     */
    async recordWelcomeBonus(userId) {
      var sb = getSupabaseClient();
      if (!sb || !userId) return;
      try {
        await sb.from('credit_ledger').insert({
          user_id: userId,
          amount: 100,
          type: 'WELCOME_BONUS',
          reason: 'Welcome bonus on signup',
          reference_type: 'SYSTEM',
          idempotency_key: 'welcome:' + userId,
          status: 'COMPLETED'
        });
      } catch (e) {}
    },

          /**
       * Store non-sensitive local profile data only.
       * Never store account passwords in browser storage.
       */
      saveLocalAccount(email, profile) {
        try {
          if (!email || !profile) return;

          var accounts = JSON.parse(
            localStorage.getItem(STORAGE_KEYS.REGISTERED_ACCOUNTS) || '{}'
          );

          accounts[email.toLowerCase()] = {
            email: email,
            profile: profile,
            savedAt: new Date().toISOString()
          };

          localStorage.setItem(
            STORAGE_KEYS.REGISTERED_ACCOUNTS,
            JSON.stringify(accounts)
          );
        } catch (e) {
          console.warn('[GyanSetuAuth] Local profile cache warning:', e);
        }
      },

    getLocalAccount(email) {
      try {
        var accounts = JSON.parse(localStorage.getItem(STORAGE_KEYS.REGISTERED_ACCOUNTS) || '{}');
        return accounts[email.toLowerCase()] || null;
      } catch (e) {
        return null;
      }
    },


    /**
     * Register exclusively through Supabase Auth.
     * Profile creation and initial credits are handled by the database trigger.
     */
    async signUp(params) {
      var email = (params.email || '').trim().toLowerCase();
      var password = params.password;
      var fullName = (params.fullName || email.split('@')[0]).trim();
      var department = (params.department || 'General').trim();
      var studyTrack = window.GyanSetuCurriculum
        ? window.GyanSetuCurriculum.normalizeTrack(params.studyTrack)
        : (params.studyTrack || 'btech-cse');

      if (!email || !password) {
        return { success: false, error: 'Email and password are required.' };
      }

      if (password.length < 8) {
        return {
          success: false,
          error: 'Password must be at least 8 characters long.'
        };
      }

      var sb = await (window.supabaseReady || Promise.resolve(getSupabaseClient()));

      if (!sb || !sb.auth) {
        return {
          success: false,
          error: 'Authentication service is unavailable. Please try again later.'
        };
      }

      try {
        var { data, error } = await sb.auth.signUp({
          email: email,
          password: password,
          options: {
            data: {
              full_name: fullName,
              department: department,
              study_track: studyTrack
            },
            emailRedirectTo: window.location.origin + '/dashboard.html'
          }
        });

        if (error) {
          console.error('[GyanSetuAuth] Signup failed:', error.message);

          return {
            success: false,
            error: error.message || 'Unable to create your account. Please try again.'
          };
        }

        if (!data || !data.user) {
          return {
            success: false,
            error: 'Signup could not be completed. Please try again.'
          };
        }

        if (data.session) {
          return {
            success: true,
            mode: 'supabase_active',
            needsEmailConfirmation: false,
            user: data.user,
            message: 'Your account has been created successfully.'
          };
        }

        return {
          success: true,
          mode: 'supabase_email_pending',
          needsEmailConfirmation: true,
          user: data.user,
          message: 'Please check your email and confirm your account before signing in.'
        };

      } catch (authErr) {
        console.error('[GyanSetuAuth] Signup exception:', authErr);

        return {
          success: false,
          error: 'Unable to contact the authentication service. Please try again.'
        };
      }
    },



      /**
       * Sign in exclusively through Supabase Auth.
       * A valid Supabase session and an existing database profile are required.
       */
      async signIn(params) {
        var email = (params.email || '').trim().toLowerCase();
        var password = params.password;

        if (!email || !password) {
          return {
            success: false,
            error: 'Please enter your email and password.'
          };
        }

        var sb = await (window.supabaseReady || Promise.resolve(getSupabaseClient()));

        if (!sb || !sb.auth) {
          return {
            success: false,
            error: 'Authentication service is unavailable. Please try again later.'
          };
        }

        try {
          var { data, error } = await sb.auth.signInWithPassword({
            email: email,
            password: password
          });

          if (error) {
            var errMsg = error.message || '';

            if (errMsg.toLowerCase().includes('email not confirmed')) {
              return {
                success: false,
                isUnconfirmed: true,
                email: email,
                error: 'Please confirm your email address before signing in.'
              };
            }

            return {
              success: false,
              error: errMsg === 'Invalid login credentials'
                ? 'Invalid email or password. Please check your credentials.'
                : errMsg
            };
          }

          if (!data || !data.session || !data.user) {
            return {
              success: false,
              error: 'Sign-in did not create a valid session. Please try again.'
            };
          }

          var profile = await this.fetchProfile(data.user.id);

          if (!profile) {
            await sb.auth.signOut();

            return {
              success: false,
              error: 'Your account profile is not ready. Please contact the GyanSetu administrator.'
            };
          }

          this.cacheActiveUser(data.user, profile);

          return {
            success: true,
            mode: 'supabase',
            user: data.user,
            profile: profile
          };

        } catch (authErr) {
          console.error('[GyanSetuAuth] Sign-in exception:', authErr);

          return {
            success: false,
            error: 'Unable to contact the authentication service. Please try again.'
          };
        }
      },


    /**
     * Fetch ALL real registered users across Supabase and local storage
     * Strips any mock/fake profiles so only actual registered students are displayed
     */
    async getAllRegisteredUsers() {
      var sb = getSupabaseClient();
      var usersMap = new Map();

      // Helper to merge or insert user into map taking the latest/highest values
      function mergeUser(p) {
        if (!p || (!p.id && !p.email) || String(p.id || '').startsWith('demo-')) return;
        var key = (p.email || p.id).toLowerCase();
        var existing = usersMap.get(key);
        if (!existing) {
          usersMap.set(key, {
            id: p.id || ('user_' + key.replace(/[^a-z0-9]/g, '_')),
            email: p.email || '',
            full_name: p.full_name || (p.email ? p.email.split('@')[0] : 'Campus Student'),
            department: p.department || 'Computer Science',
            role: p.role || 'learner',
            study_track: window.GyanSetuCurriculum ? window.GyanSetuCurriculum.normalizeTrack(p.study_track) : (p.study_track || 'btech-cse'),
            credits: p.credits != null && Number.isFinite(Number(p.credits)) ? Number(p.credits) : 0,
            xp: p.xp != null && Number.isFinite(Number(p.xp)) ? Number(p.xp) : 0,
            rr: p.rr != null && Number.isFinite(Number(p.rr)) ? Number(p.rr) : 1000,
            streak: Number(p.streak) || 1,
            activity_count: Number(p.activity_count) || 0,
            college: p.college || p.department || 'Graphic Era Hill University',
            city: p.city || 'Haldwani',
            state: p.state || 'Uttarakhand',
            country: p.country || 'India',
            challenge_wins: Number(p.challenge_wins) || 0
          });
        } else {
          if (p.credits != null) existing.credits = Number(p.credits) || 0;
          if (p.xp != null) existing.xp = Number(p.xp) || 0;
          if (p.rr != null && Number.isFinite(Number(p.rr))) existing.rr = Number(p.rr);
          if (p.full_name && (!existing.full_name || existing.full_name === 'Campus Student' || existing.full_name.includes('@'))) {
            existing.full_name = p.full_name;
          }
          if (p.department && (!existing.department || existing.department === 'Computer Science')) {
            existing.department = p.department;
          }
          if (p.role) existing.role = p.role;
          if (p.college) existing.college = p.college;
          if (p.city) existing.city = p.city;
          if (p.streak != null) existing.streak = Number(p.streak) || 1;
          if (p.challenge_wins != null) existing.challenge_wins = Number(p.challenge_wins) || 0;
          if (p.activity_count != null) existing.activity_count = Number(p.activity_count) || 0;
        }
      }

      // 1. Fetch from Supabase profiles table
      if (sb) {
        try {
          var { data, error } = await sb.from('public_profiles').select('*');
          if (!error && Array.isArray(data)) {
            data.forEach(mergeUser);
          }
        } catch (e) {
          console.warn('[GyanSetuAuth] Fetch profiles error:', e);
        }
      }

      // 2. Fetch from local registered accounts (multi-tab/session resilience)
      try {
        var accounts = JSON.parse(localStorage.getItem(STORAGE_KEYS.REGISTERED_ACCOUNTS) || '{}');
        Object.keys(accounts).forEach(function (email) {
          var item = accounts[email];
          if (item && item.profile) {
            mergeUser(item.profile);
          }
        });
      } catch (e) {}

      // 3. Ensure active user profile is included with latest real-time credits
      try {
        var activeProf = JSON.parse(localStorage.getItem(STORAGE_KEYS.ACTIVE_PROFILE) || 'null');
        if (activeProf && !String(activeProf.id || '').startsWith('demo-')) {
          mergeUser(activeProf);
        }
      } catch (e) {}

      // 4. Ensure active user object is included
      try {
        var activeUser = JSON.parse(localStorage.getItem(STORAGE_KEYS.ACTIVE_USER) || 'null');
        if (activeUser && !String(activeUser.id || '').startsWith('demo-')) {
          var uEmail = activeUser.email || '';
          var uName = activeUser.user_metadata?.full_name || activeUser.full_name || (uEmail ? uEmail.split('@')[0] : 'Campus Student');
          mergeUser({
            id: activeUser.id || generateUUID(),
            email: uEmail,
            full_name: uName,
            department: activeUser.user_metadata?.department || 'Computer Science',
            role: activeUser.user_metadata?.role || 'learner'
          });
        }
      } catch (e) {}

      return Array.from(usersMap.values());
    },

    /**
     * Get authenticated users for real session booking.
     * Does not include local-storage or demo accounts.
     * Requires the secure list_available_mentors database RPC.
     */
    async getAuthenticatedMentors() {
      var sb = getSupabaseClient();

      if (!sb || !sb.auth) return [];

      try {
        var { data: authData, error: authError } = await sb.auth.getUser();

        if (authError || !authData?.user) {
          console.warn('[GyanSetuAuth] Authenticated mentor lookup requires login.');
          return [];
        }

        var { data, error } = await sb.rpc('list_available_mentors');

        if (error) {
          console.error('[GyanSetuAuth] Mentor lookup failed:', error);
          return [];
        }

        return (Array.isArray(data) ? data : [])
          .filter(function (mentor) {
            return mentor &&
              mentor.id &&
              mentor.id !== authData.user.id;
          })
          .map(function (mentor) {
            return {
              id: mentor.id,
              full_name: mentor.full_name || 'GyanSetu Member',
              name: mentor.full_name || 'GyanSetu Member',
              department: mentor.department || 'General',
              role: mentor.role || 'learner',
              availability: mentor.availability || 'available'
            };
          });

      } catch (error) {
        console.error('[GyanSetuAuth] Authenticated mentor lookup error:', error);
        return [];
      }
    },


    /**
     * Get real registered peer mentors/classmates excluding the logged-in user
     */
    async getAllRegisteredPeers(excludeUserId) {
      var allUsers = await this.getAllRegisteredUsers();
      return allUsers.filter(function (p) {
        if (!p) return false;
        if (excludeUserId && (p.id === excludeUserId || String(p.id) === String(excludeUserId))) return false;
        // Never allow mock demo IDs
        if (p.id === 'demo-mentor-1' || p.id === 'demo-mentor-2' || p.id === 'demo-mentor-3') return false;
        return true;
      });
    },

    /**
     * Record dynamic activity performed by the user on GyanSetu
     */
    recordUserActivity(userId, activity) {
      if (!userId) return null;
      try {
        var key = 'gyansetu_activities_' + userId;
        var activities = JSON.parse(localStorage.getItem(key) || '[]');
        var today = new Date().toISOString().slice(0, 10);
        var lastActivityDate = localStorage.getItem('gyansetu_last_activity_' + userId);
        var previousDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        var profile = JSON.parse(localStorage.getItem(STORAGE_KEYS.ACTIVE_PROFILE) || 'null');
        var isActiveProfile = profile && profile.id === userId;
        var nextStreak = Number(profile?.streak) || 1;
        if (lastActivityDate !== today) {
          nextStreak = lastActivityDate === previousDay ? nextStreak + 1 : 1;
          localStorage.setItem('gyansetu_last_activity_' + userId, today);
        }
        var item = {
          id: generateUUID(),
          userId: userId,
          type: activity.type || 'GENERAL',
          subject: activity.subject || 'General',
          title: activity.title || '',
          xp: Number(activity.xp) || 0,
          credits: Number(activity.credits) || 0,
          timestamp: activity.timestamp || Date.now(),
          details: activity.details || {}
        };
        activities.unshift(item);
        localStorage.setItem(key, JSON.stringify(activities.slice(0, 100)));
        if (isActiveProfile) {
          profile.activity_count = (Number(profile.activity_count) || 0) + 1;
          profile.streak = nextStreak;
          profile.last_activity_at = new Date().toISOString();
          localStorage.setItem(STORAGE_KEYS.ACTIVE_PROFILE, JSON.stringify(profile));
        }
        var accounts = JSON.parse(localStorage.getItem(STORAGE_KEYS.REGISTERED_ACCOUNTS) || '{}');
        Object.keys(accounts).forEach(function (email) {
          var accountProfile = accounts[email]?.profile;
          if (accountProfile && accountProfile.id === userId) {
            accountProfile.activity_count = (Number(accountProfile.activity_count) || 0) + 1;
            accountProfile.streak = nextStreak;
            accountProfile.last_activity_at = new Date().toISOString();
          }
        });
        localStorage.setItem(STORAGE_KEYS.REGISTERED_ACCOUNTS, JSON.stringify(accounts));
        window.dispatchEvent(new CustomEvent('gyansetu:activity', { detail: item }));
        return item;
      } catch (e) {
        console.warn('[GyanSetuAuth] recordUserActivity error:', e);
        return null;
      }
    },

    /**
     * Get recent recorded activities for the user
     */
    getUserActivities(userId) {
      if (!userId) return [];
      try {
        var key = 'gyansetu_activities_' + userId;
        return JSON.parse(localStorage.getItem(key) || '[]');
      } catch (e) {
        return [];
      }
    },

    /**
     * Calculate dynamic Subject Mastery & Progress based on ACTUAL actions taken
     */
    getUserSubjectProgress(userId, ledger) {
      ledger = ledger || [];
      var activities = this.getUserActivities(userId);

      var track = window.GyanSetuCurriculum
        ? window.GyanSetuCurriculum.getTrack(
          JSON.parse(localStorage.getItem(STORAGE_KEYS.ACTIVE_PROFILE) || '{}').study_track
        )
        : null;
      var iconMap = { 'Physics': '⚛️', 'Chemistry': '🧪', 'Mathematics': '📐', 'Marketing': '📈', 'Finance & Accounting': '💰', 'Journalism & Reporting': '📰', 'Digital & Social Media': '📱' };
      var subjects = track
        ? track.subjects.map(function (item) {
          return {
            key: item[0],
            name: item[0],
            icon: iconMap[item[0]] || track.icon,
            target: 2,
            actionText: 'Practice in Arena',
            actionUrl: 'arena.html?topic=' + encodeURIComponent(item[2])
          };
        })
        : [
          { key: 'DSA', name: 'DSA', icon: '🧩', target: 2, actionText: 'Solve Problem', actionUrl: '#card-chal-dsa' },
          { key: 'Python', name: 'Python', icon: '🐍', target: 2, actionText: 'Race Arena', actionUrl: 'arena.html?topic=lang-python' }
        ];

      return subjects.map(function (sub) {
        var completedCount = 0;
        var details = [];

        // Check ledger transactions
        ledger.forEach(function (item) {
          var ref = String(item.reference_id || item.reference_type || '').toLowerCase();
          var reason = String(item.reason || '').toLowerCase();

          if (sub.key === 'DSA' && (ref === 'chal_dsa' || reason.includes('rotated array') || reason.includes('dsa'))) {
            completedCount++;
            details.push('Rotated Array Challenge Solved');
          }
          if (sub.key === 'Web Dev' && (ref === 'chal_sys' || reason.includes('escrow') || reason.includes('system design') || reason.includes('web'))) {
            completedCount++;
            details.push('System Design Challenge Solved');
          }
          if (sub.key === 'DBMS' && (ref === 'note-3' || reason.includes('dbms') || reason.includes('indexing'))) {
            completedCount++;
            details.push('DBMS Indexing Note Unlocked');
          }
          if (sub.key === 'Operating Systems' && (ref === 'note-2' || reason.includes('kernel') || reason.includes('operating system'))) {
            completedCount++;
            details.push('OS Kernel Architecture Unlocked');
          }
          if (sub.key === 'DSA' && (ref === 'note-1' || reason.includes('graphs & dp'))) {
            completedCount++;
            details.push('DSA Cheat Sheet Unlocked');
          }
        });

        // Check recorded activity log
        activities.forEach(function (act) {
          if (act.subject === sub.key || act.subject === sub.name || String(act.subject || '').toLowerCase().includes(String(sub.name).toLowerCase())) {
            completedCount++;
            if (act.title) details.push(act.title);
          }
        });

        var percent = Math.min(100, Math.round((completedCount / sub.target) * 100));
        var status = 'Not Started';
        if (percent === 0) {
          status = 'Not Started · Click to practice →';
        } else if (percent < 100) {
          status = `${percent}% · ${completedCount} of ${sub.target} done`;
        } else {
          status = '100% · Mastered 🎯';
        }

        return {
          key: sub.key,
          name: sub.name,
          icon: sub.icon,
          percent: percent,
          completed: completedCount,
          target: sub.target,
          status: status,
          actionText: sub.actionText,
          actionUrl: sub.actionUrl
        };
      });
    },

    /**
     * Synchronously check if a user is logged in
     */
    isLoggedIn() {
      try {
        if (localStorage.getItem(STORAGE_KEYS.ACTIVE_PROFILE) || 
            localStorage.getItem(STORAGE_KEYS.ACTIVE_USER) || 
            sessionStorage.getItem(STORAGE_KEYS.DEMO_MODE)) {
          return true;
        }
      } catch (e) {}
      return false;
    },

    /**
     * Require authentication on protected pages.
     * Redirects to login.html with return redirect parameter if not authenticated.
     */
    async requireAuth(options = {}) {
      if (this.isLoggedIn()) return true;

      var sb = getSupabaseClient();
      if (sb && sb.auth) {
        try {
          var { data: { session } } = await sb.auth.getSession();
          if (session && session.user) return true;
        } catch (e) {}
      }

      var currentPath = window.location.pathname.split('/').pop() || 'dashboard.html';
      var query = window.location.search || '';
      var redirectTarget = encodeURIComponent(currentPath + query);
      var loginUrl = (options.loginUrl || 'login.html') + '?redirect=' + redirectTarget;
      window.location.replace(loginUrl);
      return false;
    },

    /**
     * Sign out user completely
     */
    async logout() {
      try {
        var sb = getSupabaseClient();
        if (sb && sb.auth) {
          await sb.auth.signOut();
        }
      } catch (e) {}
      try {
        localStorage.removeItem(STORAGE_KEYS.ACTIVE_USER);
        localStorage.removeItem(STORAGE_KEYS.ACTIVE_PROFILE);
        sessionStorage.removeItem(STORAGE_KEYS.DEMO_MODE);
      } catch (e) {}
      window.location.href = 'login.html';
    }
  };

  window.GyanSetuAuth = GyanSetuAuth;
})(window);
