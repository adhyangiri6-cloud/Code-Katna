import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  CheckCircle2,
  AlertTriangle,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  ShieldCheck,
  RefreshCw,
} from 'lucide-react';
import { FactCheckResult } from '../types';

interface CommentFactCheckBadgeProps {
  factCheck?: FactCheckResult;
  onRetry?: () => void;
}

function isSafeExternalUrl(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export default function CommentFactCheckBadge({ factCheck, onRetry }: CommentFactCheckBadgeProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);

  if (!factCheck || factCheck.status === 'SKIPPED') {
    return null;
  }

  if (factCheck.status === 'ERROR') {
    return (
      <div className="mt-1.5 inline-flex items-center gap-1.5 text-[10px] font-semibold text-gray-400">
        <span>Fact-check unavailable</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-0.5 text-pink-500 hover:text-pink-600 font-bold cursor-pointer"
          >
            <RefreshCw className="w-2.5 h-2.5" />
            <span>Retry</span>
          </button>
        )}
      </div>
    );
  }

  if (factCheck.status === 'PENDING') {
    return (
      <div className="mt-1.5 inline-flex items-center gap-1.5 text-[10px] font-semibold text-pink-400 select-none">
        <Loader2 className="w-3 h-3 animate-spin" />
        <span>Verifying factual claim...</span>
      </div>
    );
  }

  const badgeConfig = {
    VERIFIED: {
      label: 'Verified',
      icon: <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />,
      pillClass: 'bg-emerald-50 border-emerald-200 text-emerald-700',
      drawerClass: 'bg-emerald-50/70 border-emerald-200/80 text-emerald-950',
      whyBtnClass: 'text-emerald-700 hover:bg-emerald-100/80',
    },
    FALSE_MISLEADING: {
      label: 'False / Misleading',
      icon: <AlertTriangle className="w-3 h-3 text-rose-600 shrink-0" />,
      pillClass: 'bg-rose-50 border-rose-200 text-rose-700',
      drawerClass: 'bg-rose-50/70 border-rose-200/80 text-rose-950',
      whyBtnClass: 'text-rose-700 hover:bg-rose-100/80',
    },
    LACKS_EVIDENCE: {
      label: 'Lacks Evidence',
      icon: <HelpCircle className="w-3 h-3 text-amber-600 shrink-0" />,
      pillClass: 'bg-amber-50 border-amber-200 text-amber-800',
      drawerClass: 'bg-amber-50/70 border-amber-200/80 text-amber-950',
      whyBtnClass: 'text-amber-800 hover:bg-amber-100/80',
    },
  }[factCheck.status];

  const safeSources = (factCheck.sources || []).filter(
    (s) => s && typeof s.uri === 'string' && isSafeExternalUrl(s.uri)
  );

  return (
    <div className="mt-2">
      <div className="flex items-center flex-wrap gap-1.5">
        <span
          className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${badgeConfig.pillClass}`}
        >
          {badgeConfig.icon}
          <span>{badgeConfig.label}</span>
        </span>

        <button
          type="button"
          onClick={() => setDrawerOpen((prev) => !prev)}
          aria-expanded={drawerOpen}
          className={`inline-flex items-center gap-0.5 text-[10px] font-bold px-2 py-0.5 rounded-full transition-colors cursor-pointer ${badgeConfig.whyBtnClass}`}
        >
          <span>Why?</span>
          {drawerOpen ? (
            <ChevronUp className="w-3 h-3" />
          ) : (
            <ChevronDown className="w-3 h-3" />
          )}
        </button>
      </div>

      <AnimatePresence initial={false}>
        {drawerOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: 'easeInOut' }}
            className="overflow-hidden"
          >
            <div
              className={`mt-1.5 p-2.5 rounded-2xl border text-[11px] leading-relaxed space-y-2 ${badgeConfig.drawerClass}`}
            >
              <div className="flex items-start gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 mt-0.5 shrink-0 opacity-75" />
                <p className="font-medium">
                  {factCheck.explanation ||
                    'Verified against live web and news reporting.'}
                </p>
              </div>

              {safeSources.length > 0 && (
                <div className="pt-1.5 border-t border-black/10 space-y-1">
                  <span className="block text-[9px] font-bold uppercase tracking-wider opacity-70">
                    Sources
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {safeSources.map((source, idx) => (
                      <a
                        key={`${source.uri}-${idx}`}
                        href={source.uri}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[10px] font-semibold bg-white/90 hover:bg-white text-gray-800 border border-black/10 rounded-full px-2.5 py-0.5 transition-all max-w-full shadow-2xs"
                      >
                        <span className="truncate max-w-[180px]">{source.title}</span>
                        <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-70" />
                      </a>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
