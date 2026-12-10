import { AlertTriangle, CheckCircle2, Clock, Info, XCircle } from 'lucide-react';

export type SemanticTone = 'success' | 'warning' | 'error' | 'info' | 'demo' | 'neutral';

export function StatusText({
  tone,
  label,
}: {
  tone: SemanticTone;
  label: string;
}) {
  const styles: Record<SemanticTone, { text: string; Icon: typeof CheckCircle2 }> = {
    success: { text: 'text-emerald-700', Icon: CheckCircle2 },
    warning: { text: 'text-amber-700', Icon: AlertTriangle },
    error: { text: 'text-red-700', Icon: XCircle },
    info: { text: 'text-blue-700', Icon: Info },
    demo: { text: 'text-amber-700', Icon: Clock },
    neutral: { text: 'text-slate-600', Icon: Info },
  };

  const { text, Icon } = styles[tone] || styles.neutral;

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 ${text}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
}

export function marketplaceLabel(type: string): string {
  switch (type) {
    case 'daraz':
      return 'Daraz Pakistan';
    case 'shopify':
      return 'Shopify';
    case 'woocommerce':
      return 'WooCommerce';
    case 'custom':
      return 'Custom Marketplace API';
    default:
      return type;
  }
}
