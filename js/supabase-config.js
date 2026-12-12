/**
 * GyanSetu — Supabase Configuration Loader
 * 
 * Supports:
 * 1. Dynamic Vercel Serverless environment variables via /api/config
 * 2. Window-level injected variables (window.ENV_SUPABASE_URL)
 * 3. Window-injected configuration for local and preview execution
 */

(function () {
  'use strict';

  var fallbackUrl = 'https://gqscoexipgfkdnscivwh.supabase.co';
var fallbackAnon = '';

window.SUPABASE_URL = (typeof window.ENV_SUPABASE_URL !== 'undefined' && window.ENV_SUPABASE_URL)
  ? window.ENV_SUPABASE_URL
  : (window.SUPABASE_URL || fallbackUrl);

window.SUPABASE_ANON = (typeof window.ENV_SUPABASE_ANON !== 'undefined' && window.ENV_SUPABASE_ANON)
  ? window.ENV_SUPABASE_ANON
  : (window.SUPABASE_ANON || fallbackAnon);

  // Set this from the deployment environment after generating VAPID keys.
  window.GYANSETU_VAPID_PUBLIC_KEY = window.ENV_GYANSETU_VAPID_PUBLIC_KEY || '';


  var resolveSupabaseReady;
  window.supabaseReady = new Promise(function (resolve) {
    resolveSupabaseReady = resolve;
  });

  function initClient() {
    if (window.sbClient) {
      window.sb = window.sbClient;
      resolveSupabaseReady(window.sbClient);
      return;
    }

         if (
        window.SUPABASE_URL &&
        window.SUPABASE_ANON &&
        typeof window.supabase !== 'undefined' &&
        typeof window.supabase.createClient === 'function'
      ) {
        try {
          window.sbClient = window.supabase.createClient(
            window.SUPABASE_URL,
            window.SUPABASE_ANON
          );
          window.sb = window.sbClient;
          console.log('[GyanSetu] Supabase client initialized:', new URL(window.SUPABASE_URL).hostname);
        } catch (e) {
          console.error('[GyanSetu] Supabase initialization failed:', e);
        }
      }

    resolveSupabaseReady(window.sbClient || null);
  }

  // Load Vercel configuration before initializing the client.
  var isWebOrigin =
    window.location.protocol === 'http:' ||
    window.location.protocol === 'https:';

  if (typeof fetch !== 'undefined' && isWebOrigin) {
    fetch('/api/config', { cache: 'no-store' })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (cfg) {
        if (cfg && cfg.supabaseUrl && cfg.supabaseAnonKey) {
          window.SUPABASE_URL = cfg.supabaseUrl;
          window.SUPABASE_ANON = cfg.supabaseAnonKey;
        }

        initClient();
      })
      .catch(function (error) {
        console.error('[GyanSetu] Config loading failed; checking window-injected configuration:', error);
        initClient();
      });
  } else {
    initClient();
  }

})();
