-- Verifikasi dua langkah (TOTP) — asesmen keamanan SATUSEHAT kontrol 18:
-- MFA wajib untuk akun berhak administratif (Super Admin, Admin Cabang).
--
-- Seluruh kolom boleh NULL dan tidak dibaca kode lama, jadi migrasi ini
-- aman berjalan sementara server masih melayani versi sebelumnya.

ALTER TABLE users
  ADD COLUMN mfa_secret           VARCHAR(255) NULL COMMENT 'Rahasia TOTP aktif, terenkripsi AES-256-GCM dengan MFA_KEY. NULL = MFA belum aktif' AFTER password_hash,
  ADD COLUMN mfa_tertunda         VARCHAR(255) NULL COMMENT 'Rahasia yang sedang didaftarkan, belum dikonfirmasi kode pertama' AFTER mfa_secret,
  ADD COLUMN mfa_kode_cadangan    JSON         NULL COMMENT 'SHA-256 kode cadangan yang belum terpakai' AFTER mfa_tertunda,
  ADD COLUMN mfa_langkah_terakhir BIGINT UNSIGNED NULL COMMENT 'Langkah waktu TOTP terakhir yang diterima — mencegah kode yang sama dipakai dua kali' AFTER mfa_kode_cadangan,
  ADD COLUMN mfa_aktif_at         DATETIME     NULL AFTER mfa_langkah_terakhir;
