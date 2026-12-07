import React, { useState } from 'react';
import { Combine, X, Loader2, ArrowRight, AlertTriangle } from 'lucide-react';
import { api } from '../../services/api';

// Gabungkan Invoice (AGENTS.md §49): booths shown as one merged booth but billed with separate invoices.
// The oldest invoice is kept; the others are canceled and their payments move to it.
const rupiah = (n) => `Rp ${(Number(n) || 0).toLocaleString('id-ID')}`;
const STATUS = { PAID: 'Lunas', PARTIAL: 'Dibayar sebagian', PENDING: 'Menunggu verifikasi', UNPAID: 'Belum bayar' };

export default function InvoiceMergeModal({ isOpen, groups, onClose, onMerged, showToast }) {
  const [confirmKey, setConfirmKey] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  if (!isOpen) return null;

  const keyOf = (g) => `${g.floorplanId}|${g.boothCode}`;
  const merge = async (g) => {
    setBusyKey(keyOf(g));
    const res = await api.mergeGroupInvoices(g.floorplanId, g.codes);
    setBusyKey(null);
    setConfirmKey(null);
    if (res?.success) {
      showToast?.(`✅ ${res.message}`);
      onMerged?.(g, res);
    } else {
      showToast?.(`⚠️ ${res?.error || 'Gagal menggabungkan invoice'}`);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-fadeIn" role="dialog" aria-modal="true" aria-label="Gabungkan Invoice Booth Gabungan">
      <div className="relative w-full max-w-3xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[88vh] text-left">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-600 flex items-center justify-center shrink-0">
              <Combine size={18} />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900 leading-tight">Gabungkan Invoice Booth Gabungan</h2>
              <p className="text-[11px] text-slate-500">Booth yang tampil sebagai satu booth di denah, tetapi invoicenya masih terpisah. Nomor invoice tertua dipakai; invoice lain dibatalkan dan pembayarannya dipindahkan.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} title="Tutup"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer">
            <X size={18} />
          </button>
        </div>

        <div className="overflow-y-auto divide-y divide-slate-100 text-xs">
          {groups.length === 0 && <div className="p-10 text-center text-slate-500">Semua booth gabungan sudah memakai satu invoice.</div>}
          {groups.map(g => {
            const k = keyOf(g);
            const r = g.result;
            return (
              <div key={k} className="p-4 space-y-3">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="font-bold text-slate-900">{g.companyName || '-'}</span>
                  <span className="font-mono font-semibold text-indigo-700">#{g.boothCode}</span>
                  {g.projectTitle && <span className="text-slate-500">• {g.projectTitle}</span>}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] gap-3 items-stretch">
                  <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 space-y-1.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Sekarang</div>
                    {g.invoices.map(inv => (
                      <div key={inv.id} className="flex flex-wrap justify-between gap-x-3">
                        <span><span className="font-mono font-semibold text-slate-800">{inv.number}</span> <span className="text-slate-500">#{inv.boothCode}</span></span>
                        <span className="text-slate-700">{rupiah(inv.total)} <span className="text-slate-500">· dibayar {rupiah(inv.paid)}</span></span>
                      </div>
                    ))}
                    {g.unbilled.map(u => (
                      <div key={u.code} className="flex flex-wrap justify-between gap-x-3 text-amber-700">
                        <span>#{u.code} belum ada invoice</span>
                        <span>+ {rupiah(u.total)}</span>
                      </div>
                    ))}
                  </div>
                  <div className="hidden sm:flex items-center text-slate-400"><ArrowRight size={16} /></div>
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-3 space-y-1">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-600">Sesudah digabung</div>
                    <div className="font-mono font-semibold text-slate-900">{r.number}</div>
                    <div className="flex justify-between"><span className="text-slate-500">Subtotal</span><span>{rupiah(r.subtotal)}</span></div>
                    {r.discount > 0 && <div className="flex justify-between"><span className="text-slate-500">Diskon</span><span className="text-emerald-700">− {rupiah(r.discount)}</span></div>}
                    {r.ppn > 0 && <div className="flex justify-between"><span className="text-slate-500">PPN {r.rate}%</span><span>{rupiah(r.ppn)}</span></div>}
                    <div className="flex justify-between font-semibold"><span>Total</span><span>{rupiah(r.total)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">Sudah dibayar</span><span className="text-emerald-700">{rupiah(r.paid)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">Sisa tagihan</span><span className="text-amber-700 font-semibold">{rupiah(r.remaining)}</span></div>
                    <div className="text-[11px] text-slate-600">Status: <b>{STATUS[r.status] || r.status}</b></div>
                  </div>
                </div>

                {g.blocked ? (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-amber-800">
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <span>{g.blocked}</span>
                  </div>
                ) : confirmKey === k ? (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <span className="text-slate-600 mr-auto">Gabungkan {g.invoices.map(i => i.number).join(' + ')} menjadi <b>{r.number}</b>?</span>
                    <button type="button" autoFocus onClick={() => setConfirmKey(null)} disabled={busyKey !== null}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-semibold cursor-pointer">Batal</button>
                    <button type="button" onClick={() => merge(g)} disabled={busyKey !== null}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer disabled:opacity-60">
                      {busyKey === k && <Loader2 size={13} className="animate-spin" />}
                      <span>Ya, gabungkan</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex justify-end">
                    <button type="button" onClick={() => setConfirmKey(k)} disabled={busyKey !== null}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-indigo-300 bg-white hover:bg-indigo-50 text-indigo-700 font-bold cursor-pointer">
                      <Combine size={13} />
                      <span>Gabungkan jadi 1 invoice</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
