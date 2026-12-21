/* SE Budget — configuration
   ---------------------------------------------------------------
   The anon key is designed to be public — it identifies your project
   in the browser and nothing more. It grants no access on its own,
   because the row-level security policies in schema.sql make the
   database itself refuse to return another user's rows.

   The service_role key is the opposite: it bypasses every policy.
   It must never appear in this file or anywhere in this repository.
   --------------------------------------------------------------- */
window.SEB_CONFIG = {
  url: 'https://wfuvnnpjsajiotmukwws.supabase.co',

  // Supabase → Settings → API → Project API keys → "anon public"
  // Replace the line below with that key.
  anonKey: 'sb_publishable_W3QSdM4LLwNJ21pYrptRRw_rqqKyjkW',

  // Google Analytics measurement ID, e.g. 'G-XXXXXXXXXX'.
  // Leave empty and no analytics code loads at all.
  // gaMeasurementId: 'G-FBLBZ5VV9Q'

  // Google Sheets sync (Settings -> Google Sheets sync). This is an OAuth
  // CLIENT ID, which — like the anon key above — is meant to be public; it
  // only identifies the app to Google, and grants nothing by itself. The
  // matching CLIENT SECRET never goes in this file: it lives only as a
  // Supabase edge function secret (GOOGLE_CLIENT_SECRET), alongside
  // GOOGLE_CLIENT_ID itself.
  //
  // From Google Cloud Console: create an OAuth 2.0 Client ID of type
  // "Web application", add https://sebudget.com as an Authorized
  // JavaScript origin (no redirect URI needed), and enable the Google
  // Sheets API for the project.
  googleSheetsClientId: '318870062716-03l08ri882e3oel1lo8pisquk0jk92pq.apps.googleusercontent.com'
};
