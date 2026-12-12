/**
 * GyanSetu Peer Network, Direct Invites, and Notification Center
 * Handles:
 *  1. Peer Connections & Extensions (Connect, Connected list, Team Direct Invites)
 *  2. Real-Time Notification Center (Online alerts, Arena practice alerts, Team invites)
 *  3. Priority Smart Search Engine (Dropdown autocomplete across Peers, Arena, Rooms, Notes)
 */

(function (window) {
  'use strict';

  var STORAGE_KEYS = {
    CONNECTIONS: 'gyansetu_peer_connections',
    NOTIFICATIONS: 'gyansetu_campus_notifications',
    ACTIVITY: 'gyansetu_peer_activity'
  };

  function getCurrentProfile() {
    try {
      return JSON.parse(localStorage.getItem('gyansetu_active_profile') || 'null');
    } catch (e) {
      return null;
    }
  }

  function notificationKey(userId) {
    return userId ? STORAGE_KEYS.NOTIFICATIONS + '_' + userId : STORAGE_KEYS.NOTIFICATIONS;
  }

  function connectionsKey(userId) {
    return userId ? STORAGE_KEYS.CONNECTIONS + '_' + userId : STORAGE_KEYS.CONNECTIONS;
  }

  function getSupabaseClient() {
    return window.sbClient || null;
  }

  function isDemoMode() {
    try {
      return sessionStorage.getItem('gyansetu_demo_mode') !== null;
    } catch (e) {
      return false;
    }
  }

  /**
   * Return the authenticated Supabase user and matching database profile.
   * LocalStorage profiles are never accepted as authentication.
   */
  async function getAuthenticatedProfile() {
    var auth = window.GyanSetuAuth;

    if (!auth || typeof auth.getCurrentUser !== 'function') {
      return null;
    }

    try {
      var current = await auth.getCurrentUser();

      if (
        !current ||
        !current.user ||
        !current.profile ||
        current.incomplete ||
        !current.user.id ||
        current.user.id !== current.profile.id
      ) {
        return null;
      }

      var sb = getSupabaseClient();
      if (!sb) return null;

      return {
        user: current.user,
        profile: current.profile,
        sb: sb
      };
    } catch (error) {
      console.warn('[GyanSetuNetwork] Authentication check failed:', error);
      return null;
    }
  }


  function resolveRegisteredPeer(peerName, peerId) {
    var sb = getSupabaseClient();
    var name = String(peerName || '').trim();
    if (!sb || !name) return Promise.resolve(null);
    var query = peerId
      ? sb.from('public_profiles').select('id, full_name').eq('id', peerId).limit(1)
      : sb.from('public_profiles').select('id, full_name').ilike('full_name', name).limit(1);
    return query
      .then(function (result) {
        if (result.error) {
          console.warn('[GyanSetuNetwork] Could not resolve invite recipient:', result.error.message);
          return null;
        }
        return Array.isArray(result.data) ? (result.data[0] || null) : (result.data || null);
      })
      .catch(function (error) {
        console.warn('[GyanSetuNetwork] Could not resolve invite recipient:', error);
        return null;
      });
  }


  // ═══════════════════════════════════════════════════════════════════════════
  // 1. PEER CONNECTIONS & EXTENSIONS SYSTEM (GyanSetuNetwork)
  // ═══════════════════════════════════════════════════════════════════════════
  var GyanSetuNetwork = {
    /**
     * Retrieve all saved connections
     */
    getConnections: function () {
      try {
        var profile = getCurrentProfile();
        var key = connectionsKey(profile?.id);
        var raw = localStorage.getItem(key) || (profile?.id ? localStorage.getItem(STORAGE_KEYS.CONNECTIONS) : null);
        if (raw) {
          var parsed = JSON.parse(raw);
          var clean = (parsed || []).filter(function (c) {
            return c && c.name && typeof c.name === 'string';
          });
          return clean;
        }
      } catch (e) {}
      return [];
    },

    saveConnections: function (list) {
      try {
        var profile = getCurrentProfile();
        localStorage.setItem(connectionsKey(profile?.id), JSON.stringify(list || []));
        window.dispatchEvent(new CustomEvent('gyansetu:connections-updated', { detail: { connections: list } }));
      } catch (e) {}
    },

    isConnected: function (peerIdOrName) {
      if (!peerIdOrName) return false;
      var clean = String(peerIdOrName).toLowerCase().trim();
      var conns = this.getConnections();
      return conns.some(function (c) {
        if (c.status && c.status !== 'accepted') return false;
        return (c.id && c.id.toLowerCase() === clean) ||
               (c.name && c.name.toLowerCase() === clean);
      });
    },

    getConnectionStatus: function (peerIdOrName) {
      var clean = String(peerIdOrName || '').toLowerCase().trim();
      var item = this.getConnections().find(function (c) {
        return (c.id && c.id.toLowerCase() === clean) ||
          (c.name && c.name.toLowerCase() === clean);
      });
      return item?.status || 'none';
    },

    /**
     * Toggle connection state with a peer
     */
    toggleConnect: async function (peer) {
      if (!peer || (!peer.id && !peer.name)) {
        return { connected: false, error: 'Invalid peer' };
      }

      var peerName = peer.name || peer.full_name || 'Campus Student';
      var conns = this.getConnections();
      var idx = conns.findIndex(function (c) {
        return c.id === peer.id ||
          (c.name && c.name.toLowerCase() === peerName.toLowerCase());
      });

      // Demo accounts remain local-only.
      if (isDemoMode()) {
        if (idx >= 0) {
          if (conns[idx].status === 'pending') {
            this.showToast('Request already sent to ' + peerName + '.');
            return { connected: false, pending: true, peer: peer };
          }
          conns.splice(idx, 1);
          this.saveConnections(conns);
          this.showToast('Removed ' + peerName + ' from your network.');
          return { connected: false, peer: peer };
        }

        var demoProfile = getCurrentProfile();
        if (!demoProfile || !demoProfile.id) {
          this.showToast('Demo profile could not be verified.');
          return { connected: false, error: 'Missing demo profile' };
        }

        conns.unshift({
          id: peer.id,
          name: peerName,
          dept: peer.dept || peer.department || 'Computer Science',
          college: peer.college || 'Graphic Era Hill University',
          avatar: peer.avatar || '👩‍💻',
          rr: peer.rr || 1000,
          tier: peer.tier || 'Silver',
          status: 'pending',
          requestedBy: demoProfile.id,
          activity: peer.activity || 'Ready for peer study',
          connectedAt: new Date().toISOString()
        });

        this.saveConnections(conns);
        this.notifyPeer(peer, peerName);
        this.showToast('🤝 Demo connection request sent to ' + peerName + '.');
        return { connected: false, pending: true, peer: peer };
      }

      // Registered accounts must have a valid Supabase session.
      var authContext = await getAuthenticatedProfile();
      if (!authContext) {
        this.showToast('Please sign in again to manage peer connections.');
        return { connected: false, error: 'Authentication required' };
      }

      var actorId = authContext.user.id;
      var registeredPeer = await resolveRegisteredPeer(peerName, peer.id);

      if (!registeredPeer || !registeredPeer.id || registeredPeer.id !== peer.id) {
        this.showToast('Could not verify this registered peer.');
        return { connected: false, error: 'Peer verification failed' };
      }

      if (registeredPeer.id === actorId) {
        this.showToast('You cannot connect with yourself.');
        return { connected: false, error: 'Cannot connect to self' };
      }

      // Registered accounts must match cached connections by exact user ID.
      var registeredIdx = conns.findIndex(function (c) {
        return c.id === registeredPeer.id;
      });

      if (registeredIdx >= 0 && conns[registeredIdx].status === 'pending') {
        this.showToast('A connection request is already pending.');
        return { connected: false, pending: true, peer: peer };
      }

      var rpcName = registeredIdx >= 0
        ? 'remove_peer_connection'
        : 'send_peer_request';

      var rpcArgs = { p_peer_id: registeredPeer.id };

      var result = await authContext.sb.rpc(rpcName, rpcArgs);

      if (result.error) {
        console.error('[GyanSetuNetwork] Peer connection RPC failed:', result.error);
        this.showToast('Could not update the connection. Please try again.');
        return { connected: false, error: result.error.message };
      }

      var response = result.data || {};

      // Handle successful RPC responses that indicate an existing relationship.
      if (response.status === 'already_pending') {
        this.showToast('A connection request is already pending.');
        return { connected: false, pending: true, peer: peer };
      }

      if (response.status === 'already_connected') {
        this.showToast('You are already connected with this peer.');
        return { connected: true, peer: peer };
      }

      if (!response.success) {
        if (response.status === 'already_pending') {
          this.showToast('A connection request is already pending.');
          return { connected: false, pending: true, peer: peer };
        }
        if (response.status === 'incoming_request_exists') {
          this.showToast('This peer has already sent you a request. Check your notifications.');
          return { connected: false, incoming: true, peer: peer };
        }
        if (response.status === 'already_connected') {
          this.showToast('You are already connected with this peer.');
          return { connected: true, peer: peer };
        }
        this.showToast(response.message || 'The connection could not be updated.');
        return { connected: false, error: response.status || 'Request failed' };
      }

      if (rpcName === 'remove_peer_connection') {
        this.saveConnections(conns.filter(function (c) {
          return c.id !== registeredPeer.id;
        }));
        this.showToast('Removed ' + peerName + ' from your network.');
        return { connected: false, peer: peer };
      }

      conns.unshift({
        id: registeredPeer.id,
        name: registeredPeer.full_name || peerName,
        dept: peer.dept || peer.department || 'Computer Science',
        college: peer.college || 'Graphic Era Hill University',
        avatar: peer.avatar || '👩‍💻',
        rr: peer.rr || 1000,
        tier: peer.tier || 'Silver',
        status: 'pending',
        requestedBy: actorId,
        activity: peer.activity || 'Ready for peer study',
        connectedAt: new Date().toISOString()
      });

      this.saveConnections(conns);
      this.showToast('🤝 Connection request sent to ' + peerName + '.');
      return { connected: false, pending: true, peer: peer };
    },

    notifyPeer: function (peer, peerName) {
      if (!isDemoMode()) return;

      try {
        var current = getCurrentProfile();
        if (!current || !current.id) return;

        var users = JSON.parse(localStorage.getItem('gyansetu_local_accounts') || '{}');
        var target = null;

        Object.keys(users).some(function (email) {
          var profile = users[email]?.profile;
          if (profile && profile.id === peer.id && profile.id !== current.id) {
            target = profile;
            return true;
          }
          return false;
        });

        if (!target) return;

        var key = notificationKey(target.id);
        var existing = JSON.parse(localStorage.getItem(key) || '[]');

        existing.unshift({
          id: 'notif_connection_' + Date.now(),
          type: 'network',
          icon: '🤝',
          title: 'New Connection Request',
          desc: (current.full_name || 'A campus peer') + ' wants to connect with you.',
          actionLabel: 'Open Peer Network',
          actionUrl: 'peers.html',
          time: 'Just now',
          unread: true
        });

        localStorage.setItem(key, JSON.stringify(existing.slice(0, 30)));
      } catch (e) {
        console.warn('[GyanSetuNetwork] Could not create demo notification:', e);
      }
    },

    acceptConnection: async function (requesterId) {
      if (!requesterId) return { success: false };

      if (isDemoMode()) {
        var demoConnections = this.getConnections();
        var demoExisting = demoConnections.find(function (c) {
          return c.id === requesterId;
        });

        if (!demoExisting) {
          this.showToast('Connection request not found.');
          return { success: false };
        }

        demoExisting.status = 'accepted';
        this.saveConnections(demoConnections);
        this.showToast('🤝 Demo connection accepted.');
        return { success: true, demo: true };
      }

      var authContext = await getAuthenticatedProfile();
      if (!authContext) {
        this.showToast('Please sign in again to respond to requests.');
        return { success: false, error: 'Authentication required' };
      }

      var result = await authContext.sb.rpc('respond_peer_request', {
        p_requester_id: requesterId,
        p_decision: 'accepted'
      });

      if (result.error || !result.data?.success) {
        console.error('[GyanSetuNetwork] Accept request failed:', result.error || result.data);
        this.showToast('Could not accept this request.');
        return { success: false };
      }

      await this.syncRemoteConnections();
      await this.syncRemoteNotifications();
      this.showToast('🤝 Connection accepted.');

      return { success: true };
    },

    rejectConnection: async function (requesterId) {
      if (!requesterId) return { success: false };

      if (isDemoMode()) {
        var demoConnections = this.getConnections().filter(function (c) {
          return c.id !== requesterId;
        });
        this.saveConnections(demoConnections);
        this.showToast('Demo connection request declined.');
        return { success: true, demo: true };
      }

      var authContext = await getAuthenticatedProfile();
      if (!authContext) {
        this.showToast('Please sign in again to respond to requests.');
        return { success: false, error: 'Authentication required' };
      }

      var result = await authContext.sb.rpc('respond_peer_request', {
        p_requester_id: requesterId,
        p_decision: 'rejected'
      });

      if (result.error || !result.data?.success) {
        console.error('[GyanSetuNetwork] Reject request failed:', result.error || result.data);
        this.showToast('Could not decline this request.');
        return { success: false };
      }

      await this.syncRemoteConnections();
      await this.syncRemoteNotifications();
      this.showToast('Connection request declined.');

      return { success: true };
    },

    announceActivity: function (activity) {
      var profile = getCurrentProfile();
      if (!profile?.id) return;
      try {
        var throttleKey = 'gyansetu_last_presence_' + profile.id;
        var lastPresence = Number(localStorage.getItem(throttleKey) || 0);
        if (Date.now() - lastPresence < 10 * 60 * 1000) return;
        localStorage.setItem(throttleKey, String(Date.now()));
        var connections = this.getConnections();
        var event = {
          userId: profile.id,
          name: profile.full_name || 'A campus peer',
          type: activity?.type || 'active',
          title: activity?.title || 'is active on GyanSetu',
          timestamp: new Date().toISOString()
        };
        localStorage.setItem(STORAGE_KEYS.ACTIVITY, JSON.stringify(event));
        connections.forEach(function (connection) {
          var key = notificationKey(connection.id);
          var existing = JSON.parse(localStorage.getItem(key) || '[]');
          existing.unshift({
            id: 'notif_activity_' + profile.id + '_' + Date.now(),
            type: 'network',
            icon: '🟢',
            title: `${event.name} is active`,
            desc: `${event.name} ${event.title}.`,
            actionLabel: 'Open Peer Network',
            actionUrl: 'peers.html',
            time: 'Just now',
            unread: true
          });
          localStorage.setItem(key, JSON.stringify(existing.slice(0, 30)));
        });
      } catch (e) {
        console.warn('[GyanSetuNetwork] Could not announce activity:', e);
      }
    },

    /**
     * Direct 1-Click Speed Race Arena Invitation
     */
    inviteToArena: function (peerName, roomCode, team, peerId) {
      roomCode = roomCode || 'turbo-dsa-42';
      team = team || 'team1';
      var displayName;
      try { displayName = decodeURIComponent(String(peerName || 'Peer')); } catch (e) { displayName = String(peerName || 'Peer'); }
      var origin = window.location.origin;
      var path = window.location.pathname.replace(/\/[^/]*$/, '/arena.html');
      var link = origin + path + '?room=' + encodeURIComponent(roomCode) + '&team=' + encodeURIComponent(team);

      var self = this;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function () {
          self.showToast('🏎️ Race invite copied for ' + (peerName || 'Peer') + '! Share this link: ' + link);
        }).catch(function () {
          self.showToast('🏎️ Invite created: ' + link);
        });
      } else {
        self.showToast('🏎️ Invite created: ' + link);
      }

      GyanSetuNotifications.addNotification({
        type: 'racing',
        icon: '🏎️',
        title: 'Arena Match Invite Dispatched',
        desc: 'Direct invite link generated for ' + displayName + ' into Room: ' + roomCode,
        actionLabel: 'Open Arena 🏎️',
        actionUrl: link
      });

    },

    /**
     * Direct 1-Click Live Collab Room Invitation
     */
    inviteToRoom: function (peerName, roomCode) {
      roomCode = roomCode || 'study-collab-7';
      var displayName;
      try { displayName = decodeURIComponent(String(peerName || 'Peer')); } catch (e) { displayName = String(peerName || 'Peer'); }
      var origin = window.location.origin;
      var path = window.location.pathname.replace(/\/[^/]*$/, '/room.html');
      var link = origin + path + '?room=' + encodeURIComponent(roomCode);

      var self = this;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function () {
          self.showToast('⚡ Live Collab invite copied for ' + (peerName || 'Peer') + '! Link: ' + link);
        }).catch(function () {
          self.showToast('⚡ Collab room link: ' + link);
        });
      } else {
        self.showToast('⚡ Collab room link: ' + link);
      }

    },

    showToast: function (msg) {
      var toast = document.createElement('div');
      toast.className = 'fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-2xl bg-[#0B1F17] border border-[#B9F044]/50 px-4 py-3 text-xs font-bold text-white shadow-2xl animate-bounce';
      var dot = document.createElement('span');
      dot.className = 'text-[#B9F044]';
      dot.textContent = '●';

      var message = document.createElement('span');
      message.textContent = String(msg == null ? '' : msg);

      toast.appendChild(dot);
      toast.appendChild(message);
      document.body.appendChild(toast);
      setTimeout(function () {
        toast.style.transition = 'opacity 0.4s';
        toast.style.opacity = '0';
        setTimeout(function () { toast.remove(); }, 400);
      }, 3200);
    }
  };


  // ═══════════════════════════════════════════════════════════════════════════
  // 2. REAL-TIME CAMPUS NOTIFICATION CENTER (GyanSetuNotifications)
  // ═══════════════════════════════════════════════════════════════════════════
  var GyanSetuNotifications = {
    getNotifications: function () {
      try {
        var profile = getCurrentProfile();
        var key = notificationKey(profile?.id);
        var raw = localStorage.getItem(key);
        if (raw) {
          var parsed = JSON.parse(raw);
          // Strictly purge any dummy or mock alerts
          var clean = (parsed || []).filter(function (n) {
            if (!n || !n.desc) return false;
            var text = ((n.title || '') + ' ' + (n.desc || '')).toLowerCase();
            return !text.includes('rohan sharma') &&
                   !text.includes('priya verma') &&
                   !text.includes('vikram malhotra') &&
                   !text.includes('ananya joshi') &&
                   !text.includes('turbo-dsa-42') &&
                   n.id !== 'notif_1' && n.id !== 'notif_2' && n.id !== 'notif_3' && n.id !== 'notif_4';
          });
          if (clean.length !== parsed.length) {
            localStorage.setItem(key, JSON.stringify(clean));
          }
          return clean;
        }
      } catch (e) {}

      // Authentic system notification only
      var initialAlerts = [
        {
          id: 'notif_system_welcome',
          type: 'credits',
          icon: '🪙',
          title: 'Account Credits Active',
          desc: 'Your starting credit balance is active. Connect with campus peers or enter the Speed Race Arena to collaborate.',
          actionLabel: 'View Dashboard 📊',
          actionUrl: 'dashboard.html',
          time: 'Active',
          unread: false
        }
      ];
      this.saveNotifications(initialAlerts);
      return initialAlerts;
    },

    saveNotifications: function (list) {
      try {
        var profile = getCurrentProfile();
        localStorage.setItem(notificationKey(profile?.id), JSON.stringify(list || []));
        this.updateBadge();
      } catch (e) {}
    },

    getUnreadCount: function () {
      var notifs = this.getNotifications();
      return notifs.filter(function (n) { return n.unread === true; }).length;
    },

    updateBadge: function () {
      var count = this.getUnreadCount();
      var badge = document.getElementById('notification-badge');
      if (badge) {
        if (count > 0) {
          badge.textContent = count > 9 ? '9+' : count;
          badge.classList.remove('hidden');
        } else {
          badge.classList.add('hidden');
        }
      }
    },

    markAllRead: function () {
      var notifs = this.getNotifications();
      notifs.forEach(function (n) { n.unread = false; });
      this.saveNotifications(notifs);
      this.renderDropdown();
    },

    addNotification: function (notif) {
      if (!notif) return;
      var notifs = this.getNotifications();
      notif.id = notif.id || ('notif_' + Date.now());
      notif.time = notif.time || 'Just now';
      notif.unread = true;
      notifs.unshift(notif);
      if (notifs.length > 30) notifs.pop();
      this.saveNotifications(notifs);
      this.renderDropdown();
    },

    syncRemoteNotifications: async function () {
      if (isDemoMode()) return;

      var authContext = await getAuthenticatedProfile();
      if (!authContext) return;

      try {
        var result = await authContext.sb.from('peer_notifications')
          .select('id, type, icon, title, description, action_label, action_url, secondary_action_label, secondary_action_url, is_read, created_at')
          .eq('recipient_id', authContext.user.id)
          .order('created_at', { ascending: false })
          .limit(30);

        if (result.error || !Array.isArray(result.data)) return;

        var remote = result.data.map(function (item) {
          return {
            id: 'remote_' + item.id,
            type: item.type,
            icon: item.icon,
            title: item.title,
            desc: item.description,
            actionLabel: item.action_label,
            actionUrl: item.action_url,
            secondaryActionLabel: item.secondary_action_label,
            secondaryActionUrl: item.secondary_action_url,
            time: 'Recent',
            unread: !item.is_read
          };
        });

        var local = this.getNotifications().filter(function (item) {
          return !String(item.id || '').startsWith('remote_');
        });

        this.saveNotifications(remote.concat(local).slice(0, 30));
        this.renderDropdown();
      } catch (e) {
        console.warn('[GyanSetuNetwork] Could not sync remote notifications:', e);
      }
    },

    syncRemoteConnections: async function () {
      if (isDemoMode()) return;

      var authContext = await getAuthenticatedProfile();
      if (!authContext) return;

      try {
        var result = await authContext.sb.from('peer_connections')
          .select('peer_id, peer_name, status, requested_by, created_at')
          .eq('user_id', authContext.user.id)
          .order('created_at', { ascending: false });

        if (result.error || !Array.isArray(result.data)) return;

        var current = this.getConnections();
        result.data.forEach(function (item) {
          var existing = current.find(function (connection) {
            return connection.id === item.peer_id;
          });

          if (existing) {
            existing.status = item.status || existing.status || 'accepted';
            existing.requestedBy = item.requested_by || existing.requestedBy || '';
            if (item.peer_name) existing.name = item.peer_name;
          } else {
            current.push({
              id: item.peer_id,
              name: item.peer_name || 'Campus peer',
              status: item.status || 'accepted',
              requestedBy: item.requested_by || '',
              connectedAt: item.created_at || new Date().toISOString()
            });
          }
        });

        this.saveConnections(current);
      } catch (e) {
        console.warn('[GyanSetuNetwork] Could not sync remote connections:', e);
      }
    },

    renderDropdown: function (containerId) {
      var container = document.getElementById(containerId || 'notifications-list-container');
      if (!container) return;

      var notifs = this.getNotifications();

      function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
          return {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
          }[char];
        });
      }

      function safeNotificationUrl(value) {
        if (typeof value !== 'string' || !value.trim()) return '';

        var raw = value.trim();
        if (/[\u0000-\u001F\\]/.test(raw) || raw.indexOf('//') === 0) return '';

        try {
          var parsed = new URL(raw, window.location.href);
          var allowedPages = [
            '/peers.html',
            '/dashboard.html',
            '/arena.html',
            '/room.html'
          ];

          if (
            parsed.origin !== window.location.origin ||
            (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
            allowedPages.indexOf(parsed.pathname) === -1
          ) {
            return '';
          }

          return parsed.pathname + parsed.search + parsed.hash;
        } catch (error) {
          return '';
        }
      }

      if (notifs.length === 0) {
        container.innerHTML = '<div class="p-6 text-center text-xs text-slate-400">' +
          '<div class="text-2xl mb-1.5">🔔</div>' +
          '<p class="font-bold text-[#0B1F17]">No new notifications</p>' +
          '<p class="text-[11px] text-slate-400 mt-0.5">Real-time alerts for duels, study sessions, and peer connections will appear here.</p>' +
        '</div>';
        return;
      }

      container.innerHTML = notifs.map(function (n) {
        var unreadDot = n.unread ? '<span class="h-2 w-2 rounded-full bg-rose-500 shrink-0"></span>' : '';
        var bgClass = n.unread ? 'bg-[#F4FBEA]/60 border-[#B9F044]/40' : 'bg-white border-slate-100';

        var actionHtml = '';
        var actionUrl = safeNotificationUrl(n.actionUrl);
        if (n.actionLabel && actionUrl) {
          actionHtml = '<a href="' + escapeHtml(actionUrl) + '" class="mt-2 inline-flex items-center gap-1 rounded-lg bg-[#0B1F17] px-2.5 py-1 text-[10px] font-extrabold text-[#B9F044] hover:bg-[#064E3B] transition">' +
            escapeHtml(n.actionLabel) + '</a>';
        }

        var secondaryUrl = safeNotificationUrl(n.secondaryActionUrl);
        if (n.secondaryActionLabel && secondaryUrl) {
          actionHtml += '<a href="' + escapeHtml(secondaryUrl) + '" class="mt-2 ml-1 inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1 text-[10px] font-extrabold text-slate-600 hover:bg-slate-50 transition">' +
            escapeHtml(n.secondaryActionLabel) + '</a>';
        }

        return '<div class="p-3 border-b border-slate-100 flex items-start gap-3 transition hover:bg-slate-50 ' + bgClass + '">' +
          '<div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-sm">' + escapeHtml(n.icon || '🔔') + '</div>' +
          '<div class="flex-1 min-w-0">' +
            '<div class="flex items-center justify-between gap-1">' +
              '<p class="text-xs font-bold text-[#0B1F17] truncate">' + escapeHtml(n.title) + '</p>' +
              '<span class="text-[9px] font-mono text-slate-400 shrink-0">' + escapeHtml(n.time) + '</span>' +
            '</div>' +
            '<p class="text-[11px] text-slate-600 mt-0.5 leading-snug">' + escapeHtml(n.desc) + '</p>' +
            actionHtml +
          '</div>' +
          unreadDot +
        '</div>';
      }).join('');
    }
  };


  // ═══════════════════════════════════════════════════════════════════════════
  // 3. PRIORITY SMART GLOBAL SEARCH ENGINE (GyanSetuSearch)
  // ═══════════════════════════════════════════════════════════════════════════
  var GyanSetuSearch = {
    // Static index of rooms, arenas, and knowledge modules
    staticIndex: [
      { type: 'arena', category: 'Speed Race Arena', title: 'DSA Turbo Circuit', subtitle: 'Binary trees, arrays, graphs & DP code sprints', url: 'arena.html?topic=dsa', icon: '🏎️', priority: 95 },
      { type: 'arena', category: 'Speed Race Arena', title: 'Operating Systems & Concurrency Duel', subtitle: 'Processes, threads, page faults & memory races', url: 'arena.html?topic=cs-general', icon: '⚡', priority: 90 },
      { type: 'arena', category: 'Speed Race Arena', title: 'Python Algorithmic Sprint', subtitle: 'List comprehensions, dicts, recursion & generators', url: 'arena.html?topic=lang-python', icon: '🐍', priority: 90 },
      { type: 'arena', category: 'Speed Race Arena', title: 'JavaScript & Web Async Duel', subtitle: 'Event loop, Promises, closures & DOM optimizations', url: 'arena.html?topic=lang-javascript', icon: '🌐', priority: 88 },
      { type: 'arena', category: 'Speed Race Arena', title: 'Aptitude, Math & Logic Race', subtitle: 'Discrete math, quantitative reasoning & speed math', url: 'arena.html?topic=aptitude', icon: '🧩', priority: 85 },
      { type: 'room', category: 'Live Collab Rooms', title: 'Collaborative Code & Whiteboard Room', subtitle: 'Real-time multi-peer editor with WebRTC low-latency audio', url: 'room.html', icon: '💻', priority: 85 },
      { type: 'session', category: 'Peer Micro-Sessions', title: 'Book 15-Minute Peer Doubt Slot', subtitle: '1-on-1 rapid concept clearing with credit transfer after completion', url: 'session.html', icon: '📅', priority: 80 },
      { type: 'note', category: 'Study Vault', title: 'DSA Complete Sheet & Cheat Codes', subtitle: '450 standard interview problems with optimal logic', url: 'dashboard.html#vault', icon: '📄', priority: 70 },
      { type: 'note', category: 'Study Vault', title: 'Operating Systems Quick Revision Notes', subtitle: 'CPU scheduling algorithms, deadlock & paging summaries', url: 'dashboard.html#vault', icon: '📑', priority: 70 },
      { type: 'ranking', category: 'Leaderboard', title: 'Campus Department Leaderboard', subtitle: 'View global, state, and college rank tiers & RR ledgers', url: 'ranking.html', icon: '🏆', priority: 75 }
    ],

    /**
     * Executes priority scoring across queries
     */
    search: function (query, callback) {
      var q = (query || '').trim().toLowerCase();
      if (!q) {
        if (typeof callback === 'function') callback([]);
        return [];
      }

      var results = [];

      // 1. Priority 1: Peers & Mentors (Exact Name > Topic > Dept > Role)
      var registeredPeers = [];
      if (window.GyanSetuAuth?.getAllRegisteredUsers) {
        window.GyanSetuAuth.getAllRegisteredUsers().then(function (users) {
          processAll(users || []);
        }).catch(function () {
          processAll([]);
        });
      } else {
        processAll([]);
      }

      var self = this;
      function processAll(peers) {
        peers.forEach(function (p) {
          var name = (p.full_name || p.name || '').toLowerCase();
          var dept = (p.department || '').toLowerCase();
          var college = (p.college || '').toLowerCase();
          var role = (p.role || '').toLowerCase();

          var score = 0;
          if (name === q) score += 100;
          else if (name.startsWith(q)) score += 80;
          else if (name.includes(q)) score += 60;

          if (dept.includes(q)) score += 40;
          if (college.includes(q)) score += 20;
          if (role.includes(q)) score += 15;

          if (score > 0) {
            var peerDisplayName = p.full_name || p.name || 'Campus Student';
            var isConn = GyanSetuNetwork.isConnected(p.id || peerDisplayName);
            results.push({
              score: score,
              type: 'peer',
              category: 'Campus Peers & Mentors',
              title: peerDisplayName,
              subtitle: (p.department || 'Computer Science') + (p.rr ? ' • ' + p.rr + ' RR' : ''),
              avatar: p.full_name && p.full_name.charCodeAt(0) % 2 === 0 ? '👨‍💻' : '👩‍💻',
              url: 'peers.html?q=' + encodeURIComponent(peerDisplayName),
              peerObj: p,
              isConnected: isConn
            });
          }
        });

        // 2. Static Index Items (Arena, Rooms, Notes, Rankings)
        self.staticIndex.forEach(function (item) {
          var title = item.title.toLowerCase();
          var sub = item.subtitle.toLowerCase();
          var cat = item.category.toLowerCase();

          var score = 0;
          if (title.includes(q)) score += item.priority;
          else if (sub.includes(q)) score += (item.priority - 15);
          else if (cat.includes(q)) score += 30;

          if (score > 0) {
            results.push({
              score: score,
              type: item.type,
              category: item.category,
              title: item.title,
              subtitle: item.subtitle,
              icon: item.icon,
              url: item.url
            });
          }
        });

        // Sort descending by priority score
        results.sort(function (a, b) { return b.score - a.score; });

        if (typeof callback === 'function') {
          callback(results.slice(0, 8));
        }
      }
    },

    /**
     * Render the instant dropdown with high-priority results
     */
    renderDropdown: function (results, query, dropdownEl) {
      if (!dropdownEl) return;

      dropdownEl.replaceChildren();

      if (!query || results.length === 0) {
        if (!query) {
          dropdownEl.classList.add('hidden');
        } else {
          var empty = document.createElement('div');
          empty.className = 'p-5 text-center text-xs text-slate-400';
          empty.textContent = 'No direct matches for "' + query + '". Try searching for DSA, Python, or a peer name.';
          dropdownEl.appendChild(empty);
          dropdownEl.classList.remove('hidden');
        }
        return;
      }

      function addHighlightedText(parent, value, searchTerm) {
        var text = String(value == null ? '' : value);
        var term = String(searchTerm || '');
        var index = text.toLowerCase().indexOf(term.toLowerCase());

        if (!term || index === -1) {
          parent.textContent = text;
          return;
        }

        parent.appendChild(document.createTextNode(text.substring(0, index)));

        var mark = document.createElement('mark');
        mark.className = 'bg-[#B9F044]/40 text-[#0B1F17] rounded px-0.5 font-bold';
        mark.textContent = text.substring(index, index + term.length);
        parent.appendChild(mark);

        parent.appendChild(document.createTextNode(text.substring(index + term.length)));
      }

      function getSafeSearchUrl(value) {
        if (typeof value !== 'string' || !value.trim()) return '';

        try {
          var parsed = new URL(value, window.location.href);

          if (
            parsed.origin !== window.location.origin ||
            (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
          ) {
            return '';
          }

          return parsed.href;
        } catch (error) {
          return '';
        }
      }

      var wrapper = document.createElement('div');
      wrapper.className = 'p-2';

      var header = document.createElement('div');
      header.className = 'px-2 pb-1.5 pt-1 text-[10px] font-black uppercase tracking-wider text-slate-400 flex items-center justify-between';

      var count = document.createElement('span');
      count.textContent = 'Top Verified Results (' + results.length + ')';

      var priority = document.createElement('span');
      priority.className = 'text-[9px] text-[#2F6F11] font-bold';
      priority.textContent = 'Priority Matched';

      header.appendChild(count);
      header.appendChild(priority);
      wrapper.appendChild(header);

      results.forEach(function (res) {
        if (res.type === 'peer') {
          var card = document.createElement('div');
          card.className = 'rounded-xl p-2.5 hover:bg-slate-50 transition border border-transparent hover:border-slate-100 flex items-center justify-between gap-3 mb-1';

          var details = document.createElement('div');
          details.className = 'flex items-center gap-2.5 min-w-0';

          var avatar = document.createElement('span');
          avatar.className = 'text-2xl shrink-0';
          avatar.textContent = res.avatar || '👨‍💻';

          var textContainer = document.createElement('div');
          textContainer.className = 'min-w-0';

          var title = document.createElement('p');
          title.className = 'text-xs font-bold text-[#0B1F17] truncate';
          addHighlightedText(title, res.title, query);

          var subtitle = document.createElement('p');
          subtitle.className = 'text-[10px] text-slate-500 truncate';
          addHighlightedText(subtitle, res.subtitle, query);

          textContainer.appendChild(title);
          textContainer.appendChild(subtitle);
          details.appendChild(avatar);
          details.appendChild(textContainer);

          var actions = document.createElement('div');
          actions.className = 'flex items-center gap-1.5 shrink-0';

          var connectButton = document.createElement('button');
          connectButton.type = 'button';
          connectButton.className = res.isConnected
            ? 'rounded-lg bg-emerald-100 text-emerald-800 px-2 py-1 text-[10px] font-extrabold hover:bg-emerald-200 transition'
            : 'rounded-lg bg-[#0B1F17] text-[#B9F044] px-2 py-1 text-[10px] font-extrabold hover:bg-[#064E3B] transition';
          connectButton.textContent = res.isConnected ? '✓ Connected' : '+ Connect';
          connectButton.addEventListener('click', function (event) {
            event.stopPropagation();
            window.togglePeerConnectionFromSearch(res.title);
          });

          var raceButton = document.createElement('button');
          raceButton.type = 'button';
          raceButton.className = 'rounded-lg border border-[#B9F044]/40 bg-[#B9F044]/15 px-2 py-1 text-[10px] font-extrabold text-[#2F6F11] hover:bg-[#B9F044] hover:text-[#0B1F17] transition';
          raceButton.title = '1-Click Arena Invite';
          raceButton.textContent = '🏎️ Race';
          raceButton.addEventListener('click', function (event) {
            event.stopPropagation();
            window.GyanSetuNetwork.inviteToArena(res.title);
          });

          actions.appendChild(connectButton);
          actions.appendChild(raceButton);
          card.appendChild(details);
          card.appendChild(actions);
          wrapper.appendChild(card);
        } else {
          var safeUrl = getSafeSearchUrl(res.url);
          var item = document.createElement(safeUrl ? 'a' : 'div');

          item.className = 'rounded-xl p-2.5 hover:bg-slate-50 transition border border-transparent hover:border-slate-100 flex items-center justify-between gap-3 block mb-1';

          if (safeUrl) item.href = safeUrl;

          var details = document.createElement('div');
          details.className = 'flex items-center gap-2.5 min-w-0';

          var icon = document.createElement('span');
          icon.className = 'text-xl shrink-0';
          icon.textContent = res.icon || '⚡';

          var textContainer = document.createElement('div');
          textContainer.className = 'min-w-0';

          var titleRow = document.createElement('div');
          titleRow.className = 'flex items-center gap-1.5';

          var title = document.createElement('p');
          title.className = 'text-xs font-bold text-[#0B1F17] truncate';
          addHighlightedText(title, res.title, query);

          var category = document.createElement('span');
          category.className = 'rounded bg-slate-100 px-1.5 py-0.2 text-[8px] font-mono text-slate-500 uppercase';
          category.textContent = res.category || '';

          var subtitle = document.createElement('p');
          subtitle.className = 'text-[10px] text-slate-500 truncate';
          addHighlightedText(subtitle, res.subtitle, query);

          titleRow.appendChild(title);
          titleRow.appendChild(category);
          textContainer.appendChild(titleRow);
          textContainer.appendChild(subtitle);
          details.appendChild(icon);
          details.appendChild(textContainer);

          var arrow = document.createElement('span');
          arrow.className = 'text-xs text-slate-400 shrink-0';
          arrow.textContent = '→';

          item.appendChild(details);
          item.appendChild(arrow);
          wrapper.appendChild(item);
        }
      });

      dropdownEl.appendChild(wrapper);
      dropdownEl.classList.remove('hidden');
    }
  };

  // Helper for quick connect toggle from search results
  window.togglePeerConnectionFromSearch = function (peerName) {
    var res = GyanSetuNetwork.toggleConnect({ name: peerName });
    // Re-trigger current search to update button label
    var input = document.getElementById('global-search-input');
    if (input && input.value) {
      window.handleDashboardSearch(input.value);
    }
  };

  // Expose on global window object
  window.GyanSetuNetwork = GyanSetuNetwork;
  window.GyanSetuNotifications = GyanSetuNotifications;
  window.GyanSetuSearch = GyanSetuSearch;

  setTimeout(function () {
    GyanSetuNetwork.announceActivity({ type: 'presence', title: 'is currently using GyanSetu' });
    GyanSetuNetwork.syncRemoteConnections();
    GyanSetuNotifications.syncRemoteNotifications();
    window.setInterval(function () {
      GyanSetuNotifications.syncRemoteNotifications();
    }, 10000);
  }, 1200);

})(window);
