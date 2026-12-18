/**
 * desktop-notify — Web Client helper.
 *
 * Reports the currently active conversation (and whether the DSH window is
 * focused) to the host. The host uses this id — not the window title — to
 * suppress notifications for the conversation the user is already looking at,
 * while still notifying for other conversations.
 */
window.__ModuleLoader__.load({
  id: 'dsh-approval-toast',
  factory(require) {
    const React = require('react');
    const HEARTBEAT_MS = 20000;
    let currentSessionId = '';
    let clearTimer = null;

    function sendActive(sessionId, focused, keepalive) {
      try {
        fetch('/desktop-notify/api/active', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId || null, focused: !!focused }),
          keepalive: !!keepalive,
        }).catch(() => {});
      } catch (_) {
        /* host route is best-effort */
      }
    }

    function pageFocused() {
      return document.visibilityState === 'visible' && document.hasFocus();
    }

    function post(forceUnfocused) {
      sendActive(currentSessionId, !forceUnfocused && pageFocused(), !!forceUnfocused);
    }

    function scheduleClear(expected) {
      if (clearTimer) clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        clearTimer = null;
        // A newer reporter (or a different session) took over: leave it alone.
        if (expected !== undefined && currentSessionId !== expected) return;
        currentSessionId = '';
        post(false);
      }, 300);
    }

    /**
     * Prefer DSH's own definition of the conversation on screen: the session
     * retained by the main view (sessions.list row.retainedBy.mainView > 0).
     * This survives composer remounts, view tabs and the loading gap while a
     * session is being opened, where a composer-dock reporter cannot see the
     * conversation yet.
     */
    function startMainViewReporter(ctx) {
      if (typeof document === 'undefined') return null;
      let sessions;
      try {
        sessions = (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined) || ctx.sessions;
      } catch (_) {
        sessions = undefined;
      }
      if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== 'function' || typeof sessions.list.subscribe !== 'function') return null;

      let currentId = '';
      const readActive = () => {
        try {
          const snap = sessions.list.getSnapshot();
          const byId = snap && snap.byId ? snap.byId : {};
          const ids = [];
          for (const id of Object.keys(byId)) {
            const row = byId[id];
            if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) ids.push(String(row.id || id));
          }
          // During a main-view handoff both the old and the new session can be
          // retained for a moment. Keep the last settled id instead of
          // flip-flopping between the two (which briefly mis-routed approvals).
          if (ids.length > 1) return null;
          return ids[0] || '';
        } catch (_) {
          return null;
        }
      };

      let disposed = false;
      const postNow = (keepalive) => {
        if (disposed) return;
        sendActive(currentId, pageFocused(), keepalive);
      };
      const onWindow = () => postNow(false);
      const onList = () => {
        if (disposed) return;
        const next = readActive();
        // sessions.list changes for all sorts of reasons; only report when the
        // main-view session actually changed (the 20s heartbeat covers state).
        if (next === null || next === currentId) return;
        currentId = next;
        postNow(false);
      };
      const onHide = () => {
        try {
          sendActive('', false, true);
        } catch (_) {
          /* ignore */
        }
      };

      const initialId = readActive();
      currentId = initialId === null ? '' : initialId;
      let unsubscribe = () => {};
      try {
        unsubscribe = sessions.list.subscribe(onList);
      } catch (_) {
        /* ignore */
      }
      window.addEventListener('focus', onWindow);
      window.addEventListener('blur', onWindow);
      window.addEventListener('pagehide', onHide);
      window.addEventListener('pageshow', onWindow);
      document.addEventListener('visibilitychange', onWindow);
      const timer = setInterval(() => postNow(false), HEARTBEAT_MS);
      postNow(false);

      return () => {
        disposed = true;
        try {
          unsubscribe();
        } catch (_) {
          /* ignore */
        }
        window.removeEventListener('focus', onWindow);
        window.removeEventListener('blur', onWindow);
        window.removeEventListener('pagehide', onHide);
        window.removeEventListener('pageshow', onWindow);
        document.removeEventListener('visibilitychange', onWindow);
        clearInterval(timer);
        sendActive('', false, true);
      };
    }

    function ActiveSessionReporter(props) {
      const sessionId = (props && props.sessionId) || (props && props.scope && props.scope.sessionId);
      React.useEffect(() => {
        if (!sessionId) return () => {};
        const sid = String(sessionId);
        if (clearTimer) {
          clearTimeout(clearTimer);
          clearTimer = null;
        }
        currentSessionId = sid;
        post(false);
        const onWindow = () => post(false);
        const onHide = () => post(true);
        window.addEventListener('focus', onWindow);
        window.addEventListener('blur', onWindow);
        window.addEventListener('pagehide', onHide);
        window.addEventListener('pageshow', onWindow);
        document.addEventListener('visibilitychange', onWindow);
        const timer = setInterval(() => post(false), HEARTBEAT_MS);
        return () => {
          window.removeEventListener('focus', onWindow);
          window.removeEventListener('blur', onWindow);
          window.removeEventListener('pagehide', onHide);
          window.removeEventListener('pageshow', onWindow);
          document.removeEventListener('visibilitychange', onWindow);
          clearInterval(timer);
          // Only the still-current reporter may clear: a late cleanup must not
          // wipe the session a newer reporter already reported.
          if (currentSessionId === sid) scheduleClear(sid);
        };
      }, [sessionId]);
      return null;
    }

    /**
     * Open-session hints are delivered by polling, not EventSource: in DSH
     * 0.3 the /events SSE connection no longer reached the host handler, so the
     * "去处理" button did nothing. The host keeps one pending open request;
     * this loop opens it and acknowledges, then idles until the next click.
     */
    function connectOpenPoll(ctx) {
      if (typeof fetch !== 'function') return () => {};
      let stopped = false;
      let inFlight = false;
      let lastId = 0;
      const openSession = (sessionId) => {
        const workspace = (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined) || ctx.uiWorkspace;
        if (workspace && typeof workspace.openSession === 'function') workspace.openSession(sessionId);
        try {
          window.focus();
        } catch (_) {
          /* focus is best-effort */
        }
      };
      const poll = async () => {
        if (stopped || inFlight) return;
        inFlight = true;
        try {
          const res = await fetch('/desktop-notify/api/open-request', { cache: 'no-store' });
          if (res && res.ok) {
            const data = await res.json();
            const req = data && data.request;
            if (req && typeof req.id === 'number' && req.id > lastId) {
              lastId = req.id;
              if (typeof req.sessionId === 'string' && req.sessionId) openSession(req.sessionId);
              try {
                await fetch('/desktop-notify/api/open-ack', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ id: req.id }),
                });
              } catch (_) {
                /* the next poll may retry the ack */
              }
            }
          }
        } catch (_) {
          /* retry on the next tick */
        } finally {
          inFlight = false;
        }
      };
      const timer = setInterval(poll, 1000);
      poll();
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    }

    function hasMainViewSource(ctx) {
      try {
        const sessions = (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined) || ctx.sessions;
        return !!(sessions && sessions.list && typeof sessions.list.getSnapshot === 'function' && typeof sessions.list.subscribe === 'function');
      } catch (_) {
        return false;
      }
    }

    function apply(ctx) {
      try {
        ctx.effect(() => connectOpenPoll(ctx), 'desktop-notify: open-session poll');
      } catch (error) {
        console.error('[desktop-notify] open-session poll failed', error);
      }
      if (hasMainViewSource(ctx)) {
        try {
          ctx.effect(() => startMainViewReporter(ctx), 'desktop-notify: main-view active reporter');
          return;
        } catch (error) {
          console.error('[desktop-notify] main-view reporter failed; falling back to composer dock', error);
        }
      }
      try {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'desktop-notify-active-session',
              order: -100,
            },
            ActiveSessionReporter,
          ),
        );
      } catch (error) {
        console.error('[desktop-notify] active-session reporter failed', error);
      }
    }

    return { inject: ['slots'], apply };
  },
});
