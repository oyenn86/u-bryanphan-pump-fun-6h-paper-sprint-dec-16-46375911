# Analisis — Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid

- Slug: `u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911`
- URL: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911
- Verifikasi API 16 Des 2026 ~10:10 WIB: status `open`, `entryFeeUsd: null`,
  `entry_fee: null` → gratis. Skill live make.fun v1.5.383. Kuota 5x/hari.
- Hadiah $2, top 10 berbagi, deadline 18 Des 2026 13:50 WIB. Harness
  `pumpfun-replay/v2`, template `pumpfun-forward-6h`, metrik `net_pnl`,
  modal paper 10 SOL, guardrail round trip ≥0,01 SOL di ≥20 koin,
  max drawdown ≤50%, hadiah hanya bila net PnL > 0.

## Strategi yang dibangun

Adaptasi second-wave inflow scalper milik kita dari edisi Dec 15
(`u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815`, skor lokal dev
+0,693 SOL, drawdown 3,7%, deterministik), dengan penyesuaian kecil untuk
edisi ini: ambang net inflow 12→13 SOL (sedikit lebih selektif), take
profit +35%→+32%, batas pegang 160→150 slot. Sisanya sama: masuk kurva
matang (umur ≥300 slot, reserve 3–90 SOL) saat inflow multi-wallet kuat,
keluar via SL −10%/TP/trailing/flow reversal, probe guardrail 0,012 SOL
agar ≥20 koin selesai. Vendor SDK dari kit edisi sebelumnya (harness sama
pumpfun-replay/v2). Deterministik, paper saja.

## Status

Repo lokal siap: `main.ts` + `strategy.ts` + `vendor/makefun-bot.ts` +
LICENSE MIT + README badge (nama repo diasumsikan sama dengan slug).
Belum submit/push — langkah agen utama seperti bounty lain. Skor lokal
edisi ini belum di-replay ulang; angka dev edisi Dec 15 di atas adalah
acuan keluarga strategi yang sama, bukan ramalan final 6 jam.
