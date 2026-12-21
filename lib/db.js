const { createClient } = require('@supabase/supabase-js');

/**
 * Centralized Supabase client.
 *
 * The Node server runs trusted server-side code. Prefer SUPABASE_SERVICE_ROLE_KEY
 * when available (bypasses RLS for server operations) and fall back to the anon
 * key for local/dev setups. NEVER expose the service role key to the frontend.
 */
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
  // Do not throw at import time in a way that hides context; server.js performs
  // an explicit boot-time env check with a clear message. We still export a
  // client only when configured.
}

const supabase = (supabaseUrl && supabaseKey)
  ? createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;

module.exports = supabase;
module.exports.supabase = supabase;
module.exports.createSupabaseClient = createClient;
