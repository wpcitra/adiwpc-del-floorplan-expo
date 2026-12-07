import React, { useEffect, useState } from 'react';
import { FileText, X, Loader2 } from 'lucide-react';
import { api } from '../../services/api';

// "Terbitkan Invoice" of a facility request (AGENTS.md §46): Tanpa PPN or Dengan PPN (rate from Setting > Aturan
// Booking, PPN & Pajak), added on top of the items. The server computes the amounts.
const rupiah = (n) => `Rp ${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;

export default function FacilityInvoiceIssueModal({ request, onClose, onIssued, showToast }) {
  const [rate, setRate] = useState(11);
  const [withTax, setWithTax] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!request) return;
    setWithTax(true);
    api.fetchInvoiceConfig().then(cfg => {
      const r = Number(cfg?.taxRate);
      if (Number.isFinite(r) && r >= 0) setRate(r);
    });
  }, [request]);

  if (!request) return null;
  const subtotal = Number(request.total_amount) || 0;
  const ppn = withTax ? Math.round((subtotal * rate) / 100) : 0;

  const issue = async () => {
    setBusy(true);
    const res = await api.generateFacilityInvoice(request.id, { applyTax: withTax, taxRate: rate });
    setBusy(false);
    if (res?.success) {
      showToast?.(`📄 ${res.message || 'Invoice resmi berhasil diterbitkan!'}`);
      onIssued?.(res);
    } else {
      showToast?.(`⚠️ ${res?.message || res?.error || 'Gagal menerbitkan invoice'}`);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-fadeIn" role="dialog" aria-modal="true" aria-label="Terbitkan Invoice Fasilitas">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden text-left">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-200 text-blue-600 flex items-center justify-center shrink-0"><FileText size={18} /></div>
            <div>
              <h2 className="text-sm font-bold text-slate-900 leading-tight">Terbitkan Invoice Fasilitas</h2>
              <p className="text-[11px] text-slate-500">{request.company_name || '-'} • booth #{request.booth_code}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} title="Tutup" className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"><X size={18} /></button>
        </div>
        <div className="p-5 space-y-4 text-xs">
          <div className="space-y-2">
            <div className="font-bold text-slate-800">PPN</div>
            <div className="flex gap-2">
              {[[true, `Dengan PPN ${rate}%`], [false, 'Tanpa PPN']].map(([val, label]) => (
                <button key={label} type="button" onClick={() => setWithTax(val)}
                  className={`flex-1 px-3 py-2 rounded-lg border font-semibold transition-colors cursor-pointer ${withTax === val ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 space-y-1 font-mono">
            <div className="flex justify-between"><span className="text-slate-500 font-sans">Fasilitas</span><span>{rupiah(subtotal)}</span></div>
            {withTax && <div className="flex justify-between"><span className="text-slate-500 font-sans">PPN {rate}%</span><span>{rupiah(ppn)}</span></div>}
            <div className="flex justify-between font-bold text-slate-900 pt-1 border-t border-slate-200"><span className="font-sans">Total</span><span>{rupiah(subtotal + ppn)}</span></div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={busy} className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-semibold cursor-pointer">Batal</button>
            <button type="button" onClick={issue} disabled={busy}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold cursor-pointer disabled:opacity-60">
              {busy && <Loader2 size={13} className="animate-spin" />}
              <span>Terbitkan Invoice</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
