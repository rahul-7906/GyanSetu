// Vercel Serverless Function: Supabase Configuration Provider
// Supplies the public Supabase URL and anonymous key to the frontend.

export default function handler(req, res) {
  const supabaseUrl =
    process.env.SUPABASE_URL || 'https://gqscoexipgfkdnscivwh.supabase.co';

  const supabaseAnonKey =
    process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_ANON || '';

  if (!supabaseAnonKey) {
    return res.status(500).json({
      error: 'Supabase anonymous key is not configured.'
    });
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');

  return res.status(200).json({
    supabaseUrl,
    supabaseAnonKey,
    environment: process.env.VERCEL_ENV || 'production'
  });
}