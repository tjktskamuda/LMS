/*
 * Konfigurasi LMS Sekolah
 * ------------------------------------------------------------------
 * API_URL = URL Edge Function Supabase "lms" (server LMS). Bentuknya:
 *   https://<ref-proyek>.supabase.co/functions/v1/lms
 *
 * Server lama (Google Apps Script, sampai v2.7):
 *   https://script.google.com/macros/s/AKfycbyLV7vaF0odtpro_I8HQgIut_LVQyh3wRBACMGQnOYn5ZRnBwzvF1AM91lz5zbcoeaQvA/exec
 *
 * Cara mengubah langsung di GitHub: buka file ini di repo → ikon pensil
 * (Edit) → tempel URL di antara tanda petik → Commit changes.
 * Situs akan diperbarui otomatis dalam ±1 menit.
 */
window.LMS_CONFIG = {
  API_URL: 'https://gdtmcewyqemarfurbjzi.supabase.co/functions/v1/lms'
};
