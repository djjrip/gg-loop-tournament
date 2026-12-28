import Link from 'next/link';
import { ArrowLeft, Lock } from 'lucide-react';

export default function AdminPage() {
  return (
    <main className="min-h-[80vh] flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-3xl glass-card border border-amber-500/30 p-8 space-y-6 bg-[#0c101a] shadow-[0_0_50px_rgba(245,158,11,0.12)]">
        <div className="flex items-center gap-3 text-amber-400">
          <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center">
            <Lock className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] font-mono uppercase tracking-widest text-amber-400 font-bold block">
              Organizer Portal Closed
            </span>
            <h1 className="text-xl font-black text-white">Server Auth Required</h1>
          </div>
        </div>

        <p className="text-xs text-gray-300 leading-relaxed">
          The organizer portal is closed until server-side <code className="font-mono text-amber-300">ADMIN_PASSWORD</code> authentication is enabled. Client-side organizer verification and demo unlock controls have been disabled.
        </p>

        <div className="p-3 rounded-xl bg-black/40 border border-white/10 text-[11px] font-mono text-gray-400 leading-relaxed">
          Access to participant rosters, bracket controls, and audit actions requires a verified server-side session backed by durable storage.
        </div>

        <div className="pt-4 border-t border-white/10 flex justify-between items-center text-xs">
          <Link href="/" className="text-gray-300 hover:text-white flex items-center gap-1.5">
            <ArrowLeft className="w-3.5 h-3.5" /> Return Home
          </Link>
          <Link href="/bracket" className="text-[#00f0ff] hover:underline font-mono">
            View Bracket Preview
          </Link>
        </div>
      </div>
    </main>
  );
}
