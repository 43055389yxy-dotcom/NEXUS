export type BillingTransfer = {
  pmaId?: string | null;
  firstStart?: string | null;
  currentStart?: string | null;
  durationMonths?: number | null;
  status: 'active' | 'scheduled' | 'pending' | 'ended' | 'none' | 'stale' | 'unknown' | 'unavailable';
  checkedAt?: string | null;
};

const statusLabels: Record<BillingTransfer['status'], string> = {
  active: '代付中',
  scheduled: '待生效',
  pending: '待接受',
  ended: '已结束',
  none: '未代付',
  stale: '待确认',
  unknown: '待同步',
  unavailable: '读取失败',
};

function billingDate(value?: string | null) {
  return value?.slice(0, 10) || '—';
}

export function isLongBillingTransfer(transfer?: BillingTransfer) {
  return transfer?.durationMonths != null && transfer.durationMonths > 7;
}

function formatBillingMonths(months: number) {
  if (months > 7 && months < 7.05) return '7+';
  if (months > 0 && months < 0.05) return '<0.1';
  return months.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
}

export function CmaBillingDetails({ transfer, pmaName }: { transfer?: BillingTransfer; pmaName?: string }) {
  const status = transfer?.status || 'unknown';
  const refreshed = transfer?.checkedAt
    ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(transfer.checkedAt))
    : null;
  return <>
    <span className={`cma-billing-status ${status}`} title={refreshed ? `数据检查时间 ${refreshed}` : undefined}>
      <i aria-hidden="true" />{statusLabels[status]}
    </span>
    <dl className="cma-billing-details">
      <div><dt>所属 PMA</dt><dd className="cma-parent" title={transfer?.pmaId || undefined}>{pmaName || transfer?.pmaId || '—'}</dd></div>
      <div><dt>首次代付日期</dt><dd>{billingDate(transfer?.firstStart)}</dd></div>
      <div><dt>当前代付生效</dt><dd>{billingDate(transfer?.currentStart)}</dd></div>
      <div className="cma-duration" title="按实际代付账期累计计算月份"><dt>已代付时长</dt><dd>{transfer?.durationMonths == null ? '—' : <><strong>{formatBillingMonths(transfer.durationMonths)}</strong><span>个月</span></>}</dd></div>
    </dl>
  </>;
}
