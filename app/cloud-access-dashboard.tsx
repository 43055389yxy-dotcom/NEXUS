'use client';

import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { type CloudAccount } from './accounts';
import { OuAutomationPanel, type OuAutomationHandle } from './ou-automation-panel';
import { AUTOMATION_ROLE_PROVISION_FRAGMENT, OU_AUTOMATION_PROVISION_FRAGMENT } from './ou-automation-provision';
import { MFA_RECOVERY_PROVISION_FRAGMENT } from './mfa-recovery-provision';
import { ADMIN_ROLE_TRUST_FRAGMENT } from './admin-role-provision';
import { SupportBillingPanel } from './support-billing-panel';
import { SUPPORT_BILLING_PROVISION_FRAGMENT } from './support-billing-provision';
import { BillingAccessGuide } from './billing-access-guide';
import { BILLING_TRANSFER_PROVISION_FRAGMENT } from './billing-transfer-provision';

type AccountType = 'pma' | 'cma' | 'apn' | '';
type AccountRecord = { accountId: string; remark?: string; name?: string; region: string; groupId?: string; accountType?: AccountType; billingAccessConfirmedAt?: string; billingAccessReminderRequired?: boolean };
type GroupRecord = { groupId: string; name: string };
type ManagedAccount = CloudAccount & { groupId: string; accountType: AccountType; billingAccessConfirmedAt: string; billingAccessReminderRequired: boolean };
type NewAccount = { remark: string; accountId: string; region: string; groupId: string; accountType: AccountType; supportBillingParentPmaId?: string };
type PermissionUser = { userId: string; userName: string; role: string; groupIds: string[]; configured?: boolean };
type ApnQuickLink = { id: string; name: string; url: string };

function cmaSectionName(name: string) {
  return name.trim().match(/^(P\d+)(?:-|$)/i)?.[1].toUpperCase() ?? '其他';
}

function compareCmaSections(left: string, right: string) {
  if (left === '其他') return 1;
  if (right === '其他') return -1;
  return Number(left.slice(1)) - Number(right.slice(1));
}
const OPS_ACCOUNT_ID = '075550799913';
const LEGACY_OPS_ACCOUNT_ID = '590184009438';
const regions = ['us-east-1', 'us-west-2', 'ap-southeast-1', 'ap-northeast-1', 'eu-west-1'];
const GROUP_DISPLAY_ORDER = ['老代付组', 'PMA', '技术账号', 'VPN'];

export function CloudAccessDashboard({ userName, userRole }: { userName: string; userRole: 'super_admin' | 'admin' | 'user' }) {
  const isAdmin = userRole === 'super_admin' || userRole === 'admin';
  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [groups, setGroups] = useState<GroupRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [query, setQuery] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [billingGuideAccount, setBillingGuideAccount] = useState<{ id: string; name: string } | null>(null);
  const [showAddGroup, setShowAddGroup] = useState(false);
  const [editingGroup, setEditingGroup] = useState<GroupRecord | null>(null);
  const [activeMenu, setActiveMenu] = useState('');
  const [editing, setEditing] = useState<ManagedAccount | null>(null);
  const [deleting, setDeleting] = useState<ManagedAccount | null>(null);
  const [editForm, setEditForm] = useState<{ remark: string; region: string; groupId: string; accountType: AccountType }>({ remark: '', region: 'us-east-1', groupId: '', accountType: '' });
  const [groupName, setGroupName] = useState('');
  const [connecting, setConnecting] = useState<ManagedAccount | null>(null);
  const [launching, setLaunching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState('');
  const [showPermissions, setShowPermissions] = useState(false);
  const [permissionUsers, setPermissionUsers] = useState<PermissionUser[]>([]);
  const [permissionQuery, setPermissionQuery] = useState('');
  const [dirtyPermissionUsers, setDirtyPermissionUsers] = useState<string[]>([]);
  const [permissionSaveError, setPermissionSaveError] = useState('');
  const [apnLinks, setApnLinks] = useState<ApnQuickLink[]>([]);
  const [editingApnLink, setEditingApnLink] = useState<ApnQuickLink | null>(null);
  const [showApnLinkDialog, setShowApnLinkDialog] = useState(false);
  const [apnLinkName, setApnLinkName] = useState('');
  const [apnLinkUrl, setApnLinkUrl] = useState('');
  const [savingApnLink, setSavingApnLink] = useState(false);

  useEffect(() => {
    if (!activeMenu) return;

    const closeMenu = () => setActiveMenu('');
    window.addEventListener('mousedown', closeMenu);
    return () => window.removeEventListener('mousedown', closeMenu);
  }, [activeMenu]);
  const [notice, setNotice] = useState('');
  const [newAccount, setNewAccount] = useState<NewAccount>({ remark: '', accountId: '', region: 'us-east-1', groupId: '', accountType: '' });
  const [addingBillingAccount, setAddingBillingAccount] = useState(false);
  const [pmaAccountType, setPmaAccountType] = useState<'pma' | 'cma'>('cma');
  const [cmaSection, setCmaSection] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const ouAutomationRef = useRef<OuAutomationHandle>(null);
  const promptedBillingAccess = useRef(new Set<string>());

  async function loadData() {
    setLoading(true);
    setLoadError('');
    try {
      const [accountsResponse, groupsResponse] = await Promise.all([
        fetch('/api/accounts', { cache: 'no-store' }),
        fetch('/api/groups', { cache: 'no-store' }),
      ]);
      const accountsPayload = await accountsResponse.json() as { accounts?: AccountRecord[]; error?: string };
      const groupsPayload = await groupsResponse.json() as { groups?: GroupRecord[]; error?: string };
      if (!accountsResponse.ok) throw new Error(accountsPayload.error ?? '账号读取失败');
      if (!groupsResponse.ok) throw new Error(groupsPayload.error ?? '分组读取失败');
      setAccounts((accountsPayload.accounts ?? []).map(toManagedAccount));
      setGroups((groupsPayload.groups ?? []).map((group) => ({ ...group, name: group.name === 'CMA组' ? 'PMA' : group.name })));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '数据读取失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => void loadData());
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    fetch('/api/apn-monitor', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return;
        const payload = await response.json() as { links?: ApnQuickLink[] };
        setApnLinks(Array.isArray(payload.links) ? payload.links : []);
      })
      .catch(() => undefined);
  }, [isAdmin]);

  function openApnLinkDialog(link?: ApnQuickLink) {
    setEditingApnLink(link ?? null);
    setApnLinkName(link?.name ?? '');
    setApnLinkUrl(link?.url ?? '');
    setShowApnLinkDialog(true);
  }

  async function persistApnLinks(nextLinks: ApnQuickLink[]) {
    setSavingApnLink(true);
    try {
      const response = await fetch('/api/apn-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'saveQuickLinks', links: nextLinks }),
      });
      const payload = await response.json() as { links?: ApnQuickLink[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? '保存失败');
      setApnLinks(Array.isArray(payload.links) ? payload.links : nextLinks);
      setShowApnLinkDialog(false);
      setNotice('快捷链接已保存');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSavingApnLink(false);
    }
  }

  async function saveApnLink() {
    const name = apnLinkName.trim();
    const url = apnLinkUrl.trim();
    if (!name) { setNotice('请输入链接名称'); return; }
    if (!/^https:\/\//i.test(url)) { setNotice('请输入以 https:// 开头的链接'); return; }
    const nextLink = { id: editingApnLink?.id ?? crypto.randomUUID(), name, url };
    const nextLinks = editingApnLink
      ? apnLinks.map((link) => link.id === editingApnLink.id ? nextLink : link)
      : [...apnLinks, nextLink];
    await persistApnLinks(nextLinks);
  }

  async function deleteApnLink() {
    if (!editingApnLink) return;
    await persistApnLinks(apnLinks.filter((link) => link.id !== editingApnLink.id));
  }

  function launchApnLink(link: ApnQuickLink) {
    try {
      if (new URL(link.url).hostname.toLowerCase() === 'partnercentral.awspartner.com') {
        window.open(link.url, '_blank', 'noopener,noreferrer');
        return;
      }
    } catch { setNotice('链接地址不正确'); return; }
    const account = accounts.find((item) => item.groupId === selectedGroup) ?? accounts.find((item) => item.accountType === 'apn') ?? accounts.find((item) => groupNameFor(item.groupId) === 'APN');
    if (!account) { setNotice('请先在 APN 分组中添加 APN 账号'); return; }
    const params = new URLSearchParams({ accountId: account.id, roleName: 'TontianOperationsRole', destination: link.url });
    window.open(`/api/console-login?${params.toString()}`, '_blank', 'noopener,noreferrer');
  }

  useEffect(() => {
    if (loading || billingGuideAccount) return;
    const account = accounts.find((item) => item.billingAccessReminderRequired && !promptedBillingAccess.current.has(item.id));
    if (!account) return;
    promptedBillingAccess.current.add(account.id);
    setBillingGuideAccount({ id: account.id, name: account.name });
  }, [accounts, billingGuideAccount, loading]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === '/' && !isTypingTarget(event.target)) { event.preventDefault(); searchRef.current?.focus(); }
      if (isAdmin && event.key.toLowerCase() === 'n' && !isTypingTarget(event.target)) { event.preventDefault(); setShowAdd(true); }
      if (event.key === 'Escape') { setShowAdd(false); setShowAddGroup(false); setShowPermissions(false); setEditing(null); setDeleting(null); setActiveMenu(''); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isAdmin]);

  async function openPermissions() {
    setShowPermissions(true);
    setSaving(true);
    setPermissionSaveError('');
    try {
      const response = await fetch('/api/permissions', { cache: 'no-store' });
      const payload = await response.json() as { users?: PermissionUser[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? '权限读取失败');
      const roleOrder: Record<string, number> = { super_admin: 0, admin: 1, user: 2 };
      const users = [...(payload.users ?? [])].sort((a, b) => (roleOrder[a.role] ?? 3) - (roleOrder[b.role] ?? 3) || a.userName.localeCompare(b.userName, 'zh-CN'));
      setPermissionUsers(users);
      setDirtyPermissionUsers([]);
    } catch (error) { setNotice(error instanceof Error ? error.message : '权限读取失败'); }
    finally { setSaving(false); }
  }

  function updateUserGroups(userId: string, nextGroupIds: string[]) {
    setPermissionSaveError('');
    setPermissionUsers((current) => current.map((item) => item.userId === userId ? { ...item, groupIds: nextGroupIds, configured: true } : item));
    setDirtyPermissionUsers((current) => current.includes(userId) ? current : [...current, userId]);
  }

  async function saveUserPermissions() {
    const targets = permissionUsers.filter((item) => dirtyPermissionUsers.includes(item.userId));
    if (targets.length === 0) return;
    setSaving(true);
    setPermissionSaveError('');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const responses = await Promise.all(targets.map((target) => fetch('/api/permissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: target.userId, userName: target.userName, targetRole: target.role, groupIds: target.groupIds }), signal: controller.signal })));
      const failed = responses.find((response) => !response.ok);
      if (failed) { const payload = await failed.json().catch(() => ({})) as { error?: string }; throw new Error(payload.error ?? '权限保存失败'); }
      setDirtyPermissionUsers([]);
      setShowPermissions(false);
      setPermissionQuery('');
      setNotice(`已保存 ${targets.length} 位用户的分组权限`);
    } catch (error) {
      const message = error instanceof DOMException && error.name === 'AbortError'
        ? '保存超时，请重试'
        : error instanceof Error ? error.message : '权限保存失败';
      setPermissionSaveError(message);
      setNotice(message);
    } finally {
      window.clearTimeout(timeout);
      setSaving(false);
    }
  }

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const visibleAccounts = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return accounts
      .filter((account) => !needle || [account.name, account.id, account.region].some((value) => String(value ?? '').toLowerCase().includes(needle)))
      .filter((account) => selectedGroup === 'all' || (selectedGroup === 'ungrouped' ? !account.groupId : account.groupId === selectedGroup))
      .sort((a, b) => String(a.name ?? a.id ?? '').localeCompare(String(b.name ?? b.id ?? ''), 'zh-CN'));
  }, [accounts, query, selectedGroup]);

  const cmaAccounts = useMemo(() => visibleAccounts.filter((account) => (account.accountType || 'cma') === 'cma'), [visibleAccounts]);
  const pmaAccounts = useMemo(() => visibleAccounts.filter((account) => account.accountType === 'pma'), [visibleAccounts]);
  const cmaSections = useMemo(() => [...new Set(cmaAccounts.map((account) => cmaSectionName(account.name)))].sort(compareCmaSections), [cmaAccounts]);
  const activeCmaSection = cmaSections.includes(cmaSection) ? cmaSection : (cmaSections[0] ?? '');
  const displayedAccounts = useMemo(() => {
    if (groupNameFor(selectedGroup) !== 'PMA') return visibleAccounts;
    if (pmaAccountType === 'pma') return pmaAccounts;
    return cmaAccounts.filter((account) => cmaSectionName(account.name) === activeCmaSection);
  }, [visibleAccounts, selectedGroup, pmaAccountType, groups, pmaAccounts, cmaAccounts, activeCmaSection]);

  const orderedGroups = useMemo(() => [...groups].sort((left, right) => {
    const leftIndex = GROUP_DISPLAY_ORDER.indexOf(left.name);
    const rightIndex = GROUP_DISPLAY_ORDER.indexOf(right.name);
    if (leftIndex !== -1 || rightIndex !== -1) return (leftIndex === -1 ? GROUP_DISPLAY_ORDER.length : leftIndex) - (rightIndex === -1 ? GROUP_DISPLAY_ORDER.length : rightIndex);
    return left.name.localeCompare(right.name, 'zh-CN');
  }), [groups]);

  useEffect(() => {
    if (loading || orderedGroups.length === 0) return;
    const timer = window.setTimeout(() => setSelectedGroup((current) => current && (current === 'ungrouped' || groups.some((group) => group.groupId === current)) ? current : orderedGroups[0].groupId), 0);
    return () => window.clearTimeout(timer);
  }, [groups, loading, orderedGroups]);

  const provisionCommand = useMemo(() => buildProvisionCommand(newAccount.accountType), [newAccount.accountType]);
  const linkingExistingBillingCma = addingBillingAccount && newAccount.accountType === 'cma'
    && accounts.some((account) => account.id === newAccount.accountId && account.accountType === 'cma' && account.groupId === newAccount.groupId);

  function openBillingAccountForm(accountType: 'pma' | 'cma', parentId = '') {
    const group = groups.find((item) => item.name === 'PMA');
    if (!isAdmin || !group) {
      setNotice('请先确认有权管理 PMA 分组');
      return;
    }
    setAddingBillingAccount(true);
    setNewAccount({
      remark: '', accountId: '', region: 'us-east-1', groupId: group.groupId,
      accountType, supportBillingParentPmaId: parentId,
    });
    setShowAdd(true);
  }

  async function copyText(value: string, key: string) {
    await navigator.clipboard.writeText(value);
    setCopied(key);
    window.setTimeout(() => setCopied(''), 1500);
  }

  async function addGroup(event: FormEvent) {
    event.preventDefault();
    const name = groupName.trim();
    if (!name) return;
    if (groups.some((group) => group.groupId !== editingGroup?.groupId && group.name.toLowerCase() === name.toLowerCase())) { setNotice('分组已存在'); return; }
    setSaving(true);
    try {
      const response = await fetch('/api/groups', { method: editingGroup ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(editingGroup ? { groupId: editingGroup.groupId, name } : { name }) });
      const payload = await response.json() as { group?: GroupRecord; error?: string };
      if (!response.ok || !payload.group) throw new Error(payload.error ?? (editingGroup ? '修改失败' : '创建失败'));
      setGroups((current) => editingGroup ? current.map((group) => group.groupId === editingGroup.groupId ? payload.group as GroupRecord : group) : [...current, payload.group as GroupRecord]);
      setSelectedGroup(payload.group.groupId);
      setGroupName('');
      setEditingGroup(null);
      setShowAddGroup(false);
      setNotice(editingGroup ? `分组已重命名为 ${name}` : `${name} 已创建`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : (editingGroup ? '修改失败' : '创建失败'));
    } finally { setSaving(false); }
  }

  async function addAccount(event: FormEvent) {
    event.preventDefault();
    const remark = newAccount.remark.trim();
    const accountId = newAccount.accountId.trim();
    const selectedGroupName = groups.find((group) => group.groupId === newAccount.groupId)?.name;
    const registered = accounts.find((account) => account.id === accountId);
    const linkingCma = addingBillingAccount && newAccount.accountType === 'cma'
      && registered?.accountType === 'cma' && registered.groupId === newAccount.groupId;
    if ((!remark && !linkingCma) || !/^\d{12}$/.test(accountId)) { setNotice('请检查备注和账号 ID'); return; }
    if (selectedGroupName === 'PMA' && !newAccount.accountType) { setNotice('请选择 PMA 或 CMA 账号类型'); return; }
    if (addingBillingAccount && newAccount.accountType === 'cma' && !newAccount.supportBillingParentPmaId) {
      setNotice('请选择上级 PMA'); return;
    }
    if (registered && !linkingCma) { setNotice('该账号已经存在'); return; }
    setSaving(true);
    try {
      const body = linkingCma
        ? { accountId, supportBillingParentPmaId: newAccount.supportBillingParentPmaId }
        : { ...newAccount, remark, accountId };
      const response = await fetch('/api/accounts', { method: linkingCma ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const payload = await response.json() as { account?: AccountRecord; error?: string };
      if (!response.ok || !payload.account) throw new Error(payload.error ?? '保存失败');
      const addedAccount = toManagedAccount(payload.account as AccountRecord);
      setAccounts((current) => linkingCma ? current.map((account) => account.id === accountId ? addedAccount : account) : [...current, addedAccount]);
      setShowAdd(false);
      if (linkingCma) { setNotice(`${addedAccount.name} 已关联上级 PMA，可在 Support 对账里扫描原价组`); }
      else if (selectedGroupName === 'APN') setNotice(`${remark} 已添加，请执行已复制的 APN 接入命令`);
      else {
        promptedBillingAccess.current.add(accountId);
        setBillingGuideAccount({ id: accountId, name: remark });
      }
      setNewAccount({ remark: '', accountId: '', region: 'us-east-1', groupId: selectedGroup !== 'ungrouped' ? selectedGroup : '', accountType: selectedGroupName === 'APN' ? 'apn' : '' });
      if (!addingBillingAccount && (selectedGroupName === '老代付组' || (selectedGroupName === 'PMA' && newAccount.accountType === 'cma'))) await ouAutomationRef.current?.initializeAccount(accountId);
      else if (!linkingCma && selectedGroupName !== 'APN') setNotice(`${remark} 已添加`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败');
    } finally { setSaving(false); }
  }

  async function changeGroup(accountId: string, groupId: string) {
    const previous = accounts;
    setAccounts((current) => current.map((account) => account.id === accountId ? { ...account, groupId } : account));
    try {
      const response = await fetch('/api/accounts', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId, groupId }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? '移动失败');
      setNotice('分组已更新');
    } catch (error) {
      setAccounts(previous);
      setNotice(error instanceof Error ? error.message : '移动失败');
    }
  }

  async function confirmBillingAccess(accountId: string) {
    setSaving(true);
    try {
      const response = await fetch('/api/accounts', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId, billingAccessConfirmed: true }) });
      const payload = await response.json() as { account?: AccountRecord; error?: string };
      if (!response.ok || !payload.account) throw new Error(payload.error ?? '记录失败');
      const updated = toManagedAccount(payload.account);
      setAccounts((current) => current.map((account) => account.id === updated.id ? updated : account));
      setBillingGuideAccount(null);
      setNotice('账单访问已记录');
    } catch (error) { setNotice(error instanceof Error ? error.message : '记录失败'); }
    finally { setSaving(false); }
  }

  function openEdit(account: ManagedAccount) {
    setActiveMenu('');
    setEditing(account);
    setEditForm({ remark: account.name, region: account.region, groupId: account.groupId, accountType: account.accountType || (groupNameFor(account.groupId) === 'PMA' ? 'cma' : '') });
  }

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (!editing || !editForm.remark.trim()) return;
    setSaving(true);
    try {
      const response = await fetch('/api/accounts', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: editing.id, remark: editForm.remark.trim(), region: editForm.region, groupId: editForm.groupId, accountType: editForm.accountType }),
      });
      const payload = await response.json() as { account?: AccountRecord; error?: string };
      if (!response.ok || !payload.account) throw new Error(payload.error ?? '保存失败');
      const updated = toManagedAccount(payload.account);
      setAccounts((current) => current.map((account) => account.id === updated.id ? updated : account));
      setEditing(null);
      setNotice('已保存');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败');
    } finally { setSaving(false); }
  }

  async function removeAccount() {
    if (!deleting) return;
    setSaving(true);
    try {
      const response = await fetch('/api/accounts', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: deleting.id }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? '删除失败');
      setAccounts((current) => current.filter((account) => account.id !== deleting.id));
      setDeleting(null);
      setNotice('已从平台移除');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '删除失败');
    } finally { setSaving(false); }
  }

  function launchConsole(account: ManagedAccount) {
    if (launching) return;
    setLaunching(true);
    setConnecting(account);
    const loginUrl = `/api/console-login?accountId=${encodeURIComponent(account.id)}&roleName=${encodeURIComponent(account.roleName)}`;
    const popup = window.open(loginUrl, '_blank');
    if (popup) popup.opener = null;
    else setNotice('浏览器阻止了新窗口，请允许弹窗');
    window.setTimeout(() => {
      setConnecting(null);
      setLaunching(false);
    }, 1200);
  }

  function groupCount(groupId: string) { return accounts.filter((account) => groupId === 'ungrouped' ? !account.groupId : account.groupId === groupId).length; }
  function groupNameFor(groupId: string) { return groups.find((group) => group.groupId === groupId)?.name ?? '未分组'; }
  function openGroupDialog(group?: GroupRecord) { setEditingGroup(group ?? null); setGroupName(group?.name ?? ''); setShowAddGroup(true); }
  function closeGroupDialog() { setShowAddGroup(false); setEditingGroup(null); setGroupName(''); }

  return (
    <main className="console-shell">
      <header className="console-header">
        <a className="console-brand" href="#top"><span>N</span><strong>NEXUS</strong><small>AWS 账号管理</small></a>
        <div className="header-search"><span>⌕</span><input ref={searchRef} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、账号 ID、区域" /><kbd>/</kbd></div>
        <div className="header-actions"><SupportBillingPanel onNotice={setNotice} onAddAccount={isAdmin ? openBillingAccountForm : undefined} /><OuAutomationPanel ref={ouAutomationRef} onNotice={setNotice} /><button type="button" className="permission-button" onClick={() => window.location.assign('/credit-monitor')}>代金券监控</button><button type="button" className="permission-button" onClick={() => window.location.assign('/apn-monitor')}>APN 监控</button>{isAdmin && <button className="permission-button" onClick={() => void openPermissions()}>权限设置</button>}<button className="add-button" onClick={() => { setAddingBillingAccount(false); setNewAccount((current) => ({ ...current, supportBillingParentPmaId: undefined })); setShowAdd(true); }}><span>+</span> 添加账号</button></div>
      </header>

      <div className="platform-layout" id="top">
        <aside className="group-sidebar">
          <div className="sidebar-title"><h2>账号分组</h2>{isAdmin && <button onClick={() => openGroupDialog()} aria-label="添加分组">+</button>}</div>
          <nav className="group-list">
            {orderedGroups.map((group) => <div className="group-list-item" key={group.groupId}><button className={`group-select ${selectedGroup === group.groupId ? 'active' : ''}`} onClick={() => setSelectedGroup(group.groupId)} onDragOver={(event) => { if (isAdmin) event.preventDefault(); }} onDrop={(event) => { if (!isAdmin) return; event.preventDefault(); const accountId = event.dataTransfer.getData('text/account-id'); if (accountId) void changeGroup(accountId, group.groupId); }}><span><i className="folder" />{group.name}</span><b>{groupCount(group.groupId)}</b></button>{isAdmin && <button className="group-edit" aria-label={`编辑 ${group.name}`} title="编辑分组名称" onClick={() => openGroupDialog(group)}>✎</button>}</div>)}
            {(isAdmin || accounts.some((account) => !account.groupId)) && <button className={selectedGroup === 'ungrouped' ? 'active' : ''} onClick={() => setSelectedGroup('ungrouped')} onDragOver={(event) => { if (isAdmin) event.preventDefault(); }} onDrop={(event) => { if (!isAdmin) return; event.preventDefault(); const accountId = event.dataTransfer.getData('text/account-id'); if (accountId) void changeGroup(accountId, ''); }}><span><i className="folder empty" />未分组</span><b>{groupCount('ungrouped')}</b></button>}
          </nav>
        </aside>

        <section className="console-content">
          <div className="content-head">
            <div><h1>{selectedGroup === 'ungrouped' ? '未分组' : groupNameFor(selectedGroup)}</h1><span>{visibleAccounts.length}</span></div>
          </div>

          {loading && <div className="accounts-layout">{[0,1,2,3].map((item) => <div className="account-tile loading-tile" key={item} />)}</div>}
          {!loading && loadError && <div className="inline-state error"><span>!</span><strong>{loadError}</strong><button onClick={() => void loadData()}>重试</button></div>}
          {!loading && !loadError && (<>
          {groupNameFor(selectedGroup) === 'PMA' && <div className="pma-account-filters"><div className="cma-primary"><button type="button" className={`cma-mode-button ${pmaAccountType === 'cma' ? 'active' : ''}`} aria-pressed={pmaAccountType === 'cma'} onClick={() => setPmaAccountType('cma')}>CMA 客户账号 <b>{cmaAccounts.length}</b></button>{pmaAccountType === 'cma' && cmaSections.length > 0 && <div className="cma-account-tabs" role="tablist" aria-label="CMA 账号分组">{cmaSections.map((section) => <button type="button" key={section} aria-pressed={activeCmaSection === section} className={activeCmaSection === section ? 'active' : ''} onClick={() => setCmaSection(section)}>{section}<b>{cmaAccounts.filter((account) => cmaSectionName(account.name) === section).length}</b></button>)}</div>}</div><button type="button" className={`pma-mode-button ${pmaAccountType === 'pma' ? 'active' : ''}`} aria-pressed={pmaAccountType === 'pma'} onClick={() => setPmaAccountType('pma')}>PMA 管理账号 <b>{pmaAccounts.length}</b></button></div>}
          <div className="accounts-layout">
              {displayedAccounts.map((account, index) => (
                <article className="account-tile clickable note-only" key={account.id} style={{ animationDelay: `${index * 55}ms` }} onClick={() => launchConsole(account)} onKeyDown={(event) => { if (event.key === 'Enter') launchConsole(account); }} onDragStart={(event) => { if (!isAdmin) return; event.dataTransfer.setData('text/account-id', account.id); event.dataTransfer.effectAllowed = 'move'; }} draggable={isAdmin} role="button" tabIndex={0} aria-label={`进入 ${account.name} AWS 控制台`} title={isAdmin ? '点击进入 AWS，拖动可调整分组' : '点击进入 AWS'}>
                  <h2>{account.name}</h2>
                  {isAdmin && <button className="card-menu-button" onClick={(event) => { event.stopPropagation(); setActiveMenu((current) => current === account.id ? '' : account.id); }} onMouseDown={(event) => event.stopPropagation()} aria-label="账号操作">•••</button>}
                  {isAdmin && activeMenu === account.id && <div className="card-menu" onClick={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}><button onClick={() => openEdit(account)}>编辑备注</button>{account.accountType !== 'apn' && <button onClick={() => { setActiveMenu(''); setBillingGuideAccount({ id: account.id, name: account.name }); }}>账单访问教程</button>}<button className="danger" onClick={() => { setActiveMenu(''); setDeleting(account); }}>删除记录</button></div>}
                </article>
              ))}
            </div>
            {groupNameFor(selectedGroup) === 'APN' && (
              <section className="apn-quick-links">
                <div className="apn-quick-links-heading">
                  <div><span>APN 快捷入口</span><h2>常用链接</h2></div>
                  {isAdmin && <button type="button" onClick={() => openApnLinkDialog()}>添加链接</button>}
                </div>
                <div className="apn-quick-links-grid">
                  {apnLinks.map((link) => (
                    <article className="apn-quick-link-card" key={link.id} role="link" tabIndex={0} onClick={() => launchApnLink(link)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); launchApnLink(link); } }}>
                      <i>↗</i><strong>{link.name}</strong><span>{new URL(link.url).hostname}</span>
                      {isAdmin && <button type="button" onClick={(event) => { event.stopPropagation(); openApnLinkDialog(link); }}>编辑</button>}
                    </article>
                  ))}
                </div>
              </section>
            )}
          </>)}
          {!loading && !loadError && visibleAccounts.length === 0 && accounts.length > 0 && <div className="inline-state"><span>⌕</span><strong>没有匹配账号</strong><button onClick={() => setQuery('')}>清除搜索</button></div>}
        </section>
      </div>

      {showAddGroup && <div className="dialog-layer" onMouseDown={(event) => event.target === event.currentTarget && closeGroupDialog()}><section className="group-dialog" role="dialog" aria-modal="true"><button className="dialog-close" onClick={() => closeGroupDialog()}>×</button><h2>{editingGroup ? '编辑分组' : '新建分组'}</h2><form onSubmit={(event) => void addGroup(event)}><label><span>分组名称</span><input autoFocus value={groupName} onChange={(event) => setGroupName(event.target.value)} placeholder="例如：新代付组" maxLength={50} /></label><div className="dialog-actions"><button type="button" className="cancel" onClick={() => closeGroupDialog()}>取消</button><button className="save" disabled={saving || !groupName.trim()}>{saving ? '保存中...' : editingGroup ? '保存修改' : '创建'}</button></div></form></section></div>}

      {showApnLinkDialog && <div className="dialog-layer" onMouseDown={(event) => event.target === event.currentTarget && setShowApnLinkDialog(false)}><section className="edit-dialog apn-link-dialog" role="dialog" aria-modal="true"><button className="dialog-close" onClick={() => setShowApnLinkDialog(false)}>×</button><h2>{editingApnLink ? '编辑链接' : '添加链接'}</h2><form onSubmit={(event) => { event.preventDefault(); void saveApnLink(); }}><label><span>链接名称</span><input autoFocus value={apnLinkName} onChange={(event) => setApnLinkName(event.target.value)} placeholder="例如：创建工单" maxLength={60} /></label><label><span>链接地址</span><input value={apnLinkUrl} onChange={(event) => setApnLinkUrl(event.target.value)} placeholder="https://" /></label><div className="dialog-actions apn-link-dialog-actions">{editingApnLink && <button type="button" className="delete-confirm" disabled={savingApnLink} onClick={() => void deleteApnLink()}>删除</button>}<span /><button type="button" className="cancel" disabled={savingApnLink} onClick={() => setShowApnLinkDialog(false)}>取消</button><button className="save" disabled={savingApnLink || !apnLinkName.trim() || !apnLinkUrl.trim()}>{savingApnLink ? '保存中...' : '保存'}</button></div></form></section></div>}

      {showPermissions && <div className="dialog-layer" onMouseDown={(event) => event.target === event.currentTarget && setShowPermissions(false)}><section className="permission-dialog" role="dialog" aria-modal="true"><button className="dialog-close" onClick={() => setShowPermissions(false)}>×</button><div className="permission-heading"><span>ACCESS CONTROL</span><h2>分组权限</h2><p>勾选用户可以查看和进入的账号分组</p></div><div className="permission-tools"><span>ITSM 用户 {permissionUsers.length}</span><input value={permissionQuery} onChange={(event) => setPermissionQuery(event.target.value)} placeholder="搜索用户" /></div>{permissionUsers.length === 0 ? <div className="permission-empty">ITSM 中暂无启用用户</div> : <div className="permission-matrix-scroll"><table className="permission-matrix"><thead><tr><th>用户</th><th>未分组</th>{groups.map((group) => <th key={group.groupId}>{group.name}</th>)}<th>快捷操作</th></tr></thead><tbody>{permissionUsers.filter((item) => !permissionQuery.trim() || item.userName.toLowerCase().includes(permissionQuery.trim().toLowerCase())).map((item) => { const isSuperAdministrator = item.role === 'super_admin'; const isAdministrator = item.role === 'admin'; const canEdit = !isSuperAdministrator && (!isAdministrator || userRole === 'super_admin'); const allGroupIds = ['__ungrouped', ...groups.map((group) => group.groupId)]; const effectiveGroupIds = isSuperAdministrator || (isAdministrator && !item.configured) ? allGroupIds : item.groupIds; const allSelected = allGroupIds.every((groupId) => effectiveGroupIds.includes(groupId)); return <tr key={item.userId} className={`${isAdministrator || isSuperAdministrator ? 'administrator' : ''} ${dirtyPermissionUsers.includes(item.userId) ? 'changed' : ''}`}><th><span>{item.userName.slice(0, 1).toUpperCase()}</span><div><strong>{item.userName}</strong><small>{isSuperAdministrator ? '超级管理员 · 全部分组' : isAdministrator ? `管理员 · ${effectiveGroupIds.length} 个分组` : `${effectiveGroupIds.length} 个分组`}</small></div></th><td><input aria-label={`${item.userName} 未分组`} type="checkbox" disabled={!canEdit} checked={effectiveGroupIds.includes('__ungrouped')} onChange={() => updateUserGroups(item.userId, effectiveGroupIds.includes('__ungrouped') ? effectiveGroupIds.filter((value) => value !== '__ungrouped') : [...effectiveGroupIds, '__ungrouped'])} /></td>{groups.map((group) => <td key={group.groupId}><input aria-label={`${item.userName} ${group.name}`} type="checkbox" disabled={!canEdit} checked={effectiveGroupIds.includes(group.groupId)} onChange={() => updateUserGroups(item.userId, effectiveGroupIds.includes(group.groupId) ? effectiveGroupIds.filter((value) => value !== group.groupId) : [...effectiveGroupIds, group.groupId])} /></td>)}<td><button disabled={!canEdit} onClick={() => updateUserGroups(item.userId, allSelected ? [] : allGroupIds)}>{isSuperAdministrator ? '全部权限' : !canEdit ? '仅超级管理员' : allSelected ? '清空' : '全部'}</button></td></tr>; })}</tbody></table></div>}<div className="permission-footer"><span className={permissionSaveError ? 'permission-error' : ''}>{permissionSaveError || (dirtyPermissionUsers.length > 0 ? `${dirtyPermissionUsers.length} 位用户待保存` : '权限已同步')}</span><div><button className="cancel" onClick={() => setShowPermissions(false)}>关闭</button><button className="save" disabled={saving || dirtyPermissionUsers.length === 0} onClick={() => void saveUserPermissions()}>{saving ? '保存中...' : dirtyPermissionUsers.length === 0 ? '已保存' : '保存权限'}</button></div></div></section></div>}

      {showAdd && (
        <div className="dialog-layer" onMouseDown={(event) => event.target === event.currentTarget && setShowAdd(false)}>
          <section className="account-dialog" role="dialog" aria-modal="true">
            <button className="dialog-close" onClick={() => setShowAdd(false)}>×</button>
            <div className="dialog-title"><h2>{addingBillingAccount ? "添加对账账号" : "添加账号"}</h2><p>{addingBillingAccount ? '通过 AWS 角色接入，不用填写 AK/SK' : groups.find((group) => group.groupId === newAccount.groupId)?.name === 'APN' ? 'APN 账号无需加入 AWS Organizations' : 'CloudShell 命令适用于代付管理账号'}</p></div>
            <form onSubmit={(event) => void addAccount(event)}>
              <div className="dialog-grid">
                <div className="account-form">
                  <label><span>备注</span><input autoFocus value={newAccount.remark} onChange={(event) => setNewAccount((current) => ({ ...current, remark: event.target.value }))} placeholder={linkingExistingBillingCma ? "沿用已登记的备注" : newAccount.accountType === 'cma' ? "例如：C6" : "例如：上海 PMA 主账号"} disabled={linkingExistingBillingCma} maxLength={100} /></label>
                  <label><span>代付账号 ID</span><input value={newAccount.accountId} onChange={(event) => setNewAccount((current) => ({ ...current, accountId: event.target.value.replace(/\D/g, '').slice(0, 12) }))} placeholder="12 位账号 ID" inputMode="numeric" /></label>
                  <label><span>分组</span><select value={newAccount.groupId} disabled={addingBillingAccount} onChange={(event) => { const groupId = event.target.value; const selectedName = groups.find((group) => group.groupId === groupId)?.name; const accountType: AccountType = selectedName === 'PMA' ? (newAccount.accountType === 'cma' ? 'cma' : 'pma') : selectedName === 'APN' ? 'apn' : ''; setNewAccount((current) => ({ ...current, groupId, accountType })); }}><option value="">未分组</option>{groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}</select></label>
                  {groups.find((group) => group.groupId === newAccount.groupId)?.name === 'PMA' && <label><span>账号类型</span><select value={newAccount.accountType} onChange={(event) => setNewAccount((current) => ({ ...current, accountType: event.target.value as AccountType, supportBillingParentPmaId: event.target.value === "cma" ? current.supportBillingParentPmaId : "" }))}><option value="pma">PMA账号</option><option value="cma">CMA账号</option></select></label>}
                  {addingBillingAccount && newAccount.accountType === 'cma' && <label><span>上级 PMA</span><select required value={newAccount.supportBillingParentPmaId ?? ''} onChange={(event) => setNewAccount((current) => ({ ...current, supportBillingParentPmaId: event.target.value }))}><option value="">选择上级 PMA</option>{accounts.filter((account) => account.groupId === newAccount.groupId && account.accountType === 'pma').map((account) => <option key={account.id} value={account.id}>{account.name} · {account.id}</option>)}</select></label>}
                  <label><span>默认区域</span><select value={newAccount.region} onChange={(event) => setNewAccount((current) => ({ ...current, region: event.target.value }))}>{regions.map((item) => <option key={item}>{item}</option>)}</select></label>
                </div>
                <div className="command-panel ready">
                  {linkingExistingBillingCma ? <div className="billing-access-steps"><strong>关联已登记的 CMA</strong><p>沿用原有角色。关联后到 Support 对账里点「重新扫描」，检查原价组和账单权限。</p></div> : <>{groups.find((group) => group.groupId === newAccount.groupId)?.name === 'APN' ? <div className="billing-access-steps">
                    <strong>APN 账号接入</strong>
                    <ol>
                      <li><b>1</b><span>使用 Root 或 IAM 管理员登录 APN 账号</span></li>
                      <li><b>2</b><a href="https://console.aws.amazon.com/billing/home#/account" target="_blank" rel="noreferrer">Root 首次开启 IAM 账单访问 ↗</a></li>
                      <li><b>3</b><span>打开 CloudShell 并执行下方命令，无需加入 Organizations</span></li>
                    </ol>
                  </div> : <div className="billing-access-steps">
                    <strong>执行前检查</strong>
                    <ol>
                      <li><b>1</b><span>Root 登录代付账号</span></li>
                      <li><b>2</b><a href="https://console.aws.amazon.com/billing/home#/account" target="_blank" rel="noreferrer">打开 AWS 账户设置 ↗</a></li>
                      <li><b>3</b><span>开启「IAM 用户和角色访问账单信息」</span></li>
                    </ol>
                  </div>}
                  <div className="command-toolbar"><strong>{newAccount.accountType === 'apn' ? 'APN CloudShell 接入命令' : '固定 CloudShell 命令'}</strong><button type="button" onClick={() => void copyText(provisionCommand, 'command')}>{copied === 'command' ? '已复制' : '复制'}</button></div>
                  <pre><code>{provisionCommand}</code></pre></>}
                </div>
              </div>
              <div className="dialog-actions"><button type="button" className="cancel" onClick={() => setShowAdd(false)}>取消</button><button className="save" disabled={saving || !/^\d{12}$/.test(newAccount.accountId) || (!newAccount.remark.trim() && !linkingExistingBillingCma) || (addingBillingAccount && newAccount.accountType === 'cma' && !newAccount.supportBillingParentPmaId)}>{saving ? '保存中...' : linkingExistingBillingCma ? '关联到上级 PMA' : '保存账号'}</button></div>
            </form>
          </section>
        </div>
      )}

      {editing && (
        <div className="dialog-layer" onMouseDown={(event) => event.target === event.currentTarget && setEditing(null)}>
          <section className="edit-dialog" role="dialog" aria-modal="true">
            <button className="dialog-close" onClick={() => setEditing(null)}>×</button>
            <h2>编辑账号</h2>
            <p className="readonly-id">{formatAccountId(editing.id)}</p>
            <form onSubmit={(event) => void saveEdit(event)}>
              <label><span>备注</span><input autoFocus value={editForm.remark} onChange={(event) => setEditForm((current) => ({ ...current, remark: event.target.value }))} maxLength={100} /></label>
              <div className="edit-grid"><label><span>分组</span><select value={editForm.groupId} onChange={(event) => { const groupId = event.target.value; const selectedName = groups.find((group) => group.groupId === groupId)?.name; setEditForm((current) => ({ ...current, groupId, accountType: selectedName === 'PMA' ? (current.accountType === 'cma' ? 'cma' : 'pma') : selectedName === 'APN' ? 'apn' : '' })); }}><option value="">未分组</option>{groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}</select></label>{groups.find((group) => group.groupId === editForm.groupId)?.name === 'PMA' && <label><span>账号类型</span><select value={editForm.accountType} onChange={(event) => setEditForm((current) => ({ ...current, accountType: event.target.value as AccountType }))}><option value="pma">PMA账号</option><option value="cma">CMA账号</option></select></label>}<label><span>默认区域</span><select value={editForm.region} onChange={(event) => setEditForm((current) => ({ ...current, region: event.target.value }))}>{regions.map((item) => <option key={item}>{item}</option>)}</select></label></div>
              <div className="dialog-actions"><button type="button" className="cancel" onClick={() => setEditing(null)}>取消</button><button className="save" disabled={saving || !editForm.remark.trim()}>{saving ? '保存中...' : '保存'}</button></div>
            </form>
          </section>
        </div>
      )}

      {deleting && (
        <div className="dialog-layer" onMouseDown={(event) => event.target === event.currentTarget && setDeleting(null)}>
          <section className="delete-dialog" role="alertdialog" aria-modal="true">
            <span className="delete-icon">!</span><h2>删除 {deleting.name}？</h2><p>只会从本平台移除记录，不会删除 AWS 账号、Role 或云资源。</p>
            <div className="dialog-actions"><button className="cancel" onClick={() => setDeleting(null)}>取消</button><button className="delete-confirm" onClick={() => void removeAccount()} disabled={saving}>{saving ? '删除中...' : '删除记录'}</button></div>
          </section>
        </div>
      )}

      {isAdmin && billingGuideAccount && <BillingAccessGuide key={billingGuideAccount.id} account={billingGuideAccount} busy={saving} onClose={() => setBillingGuideAccount(null)} onComplete={() => void confirmBillingAccess(billingGuideAccount.id)} />}
      {connecting && <div className="connection-layer" role="status"><section className="connection-box"><div className="aws-spinner"><span>aws</span><i /><i /></div><h2>正在打开</h2><p>{connecting.name}</p><div className="progress-line"><i /></div></section></div>}
      {notice && <div className="notice"><span>✓</span>{notice}</div>}
    </main>
  );
}

function toManagedAccount(account: AccountRecord): ManagedAccount { const remark = account.remark ?? account.name ?? account.accountId; const accountType: AccountType = account.accountType === 'pma' ? 'pma' : account.accountType === 'cma' ? 'cma' : account.accountType === 'apn' ? 'apn' : ''; return { id:account.accountId,name:remark,organization:remark,region:account.region,groupId:account.groupId ?? '',accountType,billingAccessConfirmedAt:account.billingAccessConfirmedAt ?? '',billingAccessReminderRequired:account.billingAccessReminderRequired === true,roleName:'TontianOperationsRole',access:'admin',environment:'production',favorite:false,lastUsed:'' }; }
function formatAccountId(accountId:string){return accountId.replace(/(\d{4})(?=\d)/g,'$1 ')}
function isTypingTarget(target:EventTarget|null){return target instanceof HTMLInputElement||target instanceof HTMLTextAreaElement||target instanceof HTMLSelectElement}
function buildProvisionCommand(accountType: AccountType){if(accountType==='apn')return buildApnApiProvisionCommand();const organizationDetection=`
ACCOUNT_MODE="standalone"
MANAGEMENT_ACCOUNT_ID=""

if MANAGEMENT_ACCOUNT_ID=$(aws organizations describe-organization --query 'Organization.ManagementAccountId' --output text 2>/dev/null); then
  if [ -z "$MANAGEMENT_ACCOUNT_ID" ] || [ "$MANAGEMENT_ACCOUNT_ID" = "None" ]; then
    MANAGEMENT_ACCOUNT_ID=$(aws organizations describe-organization --query 'Organization.MasterAccountId' --output text 2>/dev/null || true)
  fi
  if [ -n "$MANAGEMENT_ACCOUNT_ID" ] && [ "$MANAGEMENT_ACCOUNT_ID" != "None" ]; then
    if [ "$CURRENT_ACCOUNT_ID" = "$MANAGEMENT_ACCOUNT_ID" ]; then
      ACCOUNT_MODE="organization-management"
    else
      ACCOUNT_MODE="organization-member"
    fi
  fi
fi

case "$ACCOUNT_MODE" in
  organization-management) echo "检测结果：Organization 管理账号，安装完整组织功能" ;;
  organization-member) echo "检测结果：Organization 成员账号，仅安装基础账号功能" ;;
  *) echo "检测结果：无 Organization 的独立账号，仅安装基础账号功能" ;;
esac
`;const organizationFeatures=accountType==='pma'?AUTOMATION_ROLE_PROVISION_FRAGMENT:`${OU_AUTOMATION_PROVISION_FRAGMENT}\n${MFA_RECOVERY_PROVISION_FRAGMENT}`;const billingTransferFeatures=accountType==='pma'||accountType==='cma'?BILLING_TRANSFER_PROVISION_FRAGMENT:'';const script=`set -e

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

OPS_ACCOUNT_ID="${OPS_ACCOUNT_ID}"
LEGACY_OPS_ACCOUNT_ID="${LEGACY_OPS_ACCOUNT_ID}"
CURRENT_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

if [ "$CURRENT_ACCOUNT_ID" = "$OPS_ACCOUNT_ID" ] || [ "$CURRENT_ACCOUNT_ID" = "$LEGACY_OPS_ACCOUNT_ID" ]; then echo "错误：不能在运维账号执行"; exit 1; fi
${organizationDetection}

cat >/tmp/tontian-operations-trust.json <<EOF_POLICY
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["arn:aws:iam::\${OPS_ACCOUNT_ID}:role/TontianConsoleBrokerRole","arn:aws:iam::\${LEGACY_OPS_ACCOUNT_ID}:role/TontianConsoleBrokerRole"]},"Action":"sts:AssumeRole"}]}
EOF_POLICY

${ADMIN_ROLE_TRUST_FRAGMENT}

if aws iam get-role --role-name TontianOperationsRole >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name TontianOperationsRole --policy-document file:///tmp/tontian-operations-trust.json
else
  aws iam create-role --role-name TontianOperationsRole --max-session-duration 3600 --assume-role-policy-document file:///tmp/tontian-operations-trust.json
fi

if aws iam get-role --role-name TontianAdminRole >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name TontianAdminRole --policy-document file:///tmp/tontian-admin-trust.json
else
  aws iam create-role --role-name TontianAdminRole --max-session-duration 3600 --assume-role-policy-document file:///tmp/tontian-admin-trust.json
fi

aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/ReadOnlyAccess
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/job-function/Billing
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/AWSSupportAccess
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/AWSAccountManagementReadOnlyAccess
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/AWSCloudShellFullAccess
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/AWSPartnerCentralFullAccess
cat >/tmp/tontian-billing-preferences.json <<'EOF_BILLING_PREFERENCES'
{"Version":"2012-10-17","Statement":[{"Sid":"ManageBillingPreferences","Effect":"Allow","Action":["billing:Get*","billing:List*","billing:Update*"],"Resource":"*"}]}
EOF_BILLING_PREFERENCES
aws iam put-role-policy --role-name TontianOperationsRole --policy-name TontianBillingPreferences --policy-document file:///tmp/tontian-billing-preferences.json
aws iam attach-role-policy --role-name TontianAdminRole --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
aws iam attach-role-policy --role-name TontianAdminRole --policy-arn arn:aws:iam::aws:policy/AWSPartnerCentralFullAccess

if [ "$ACCOUNT_MODE" = "organization-management" ]; then
cat >/tmp/tontian-organization-operations.json <<'EOF_ORG'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["organizations:MoveAccount","organizations:InviteAccountToOrganization"],"Resource":"*"}]}
EOF_ORG
aws iam put-role-policy --role-name TontianOperationsRole --policy-name TontianOrganizationOperations --policy-document file:///tmp/tontian-organization-operations.json
${organizationFeatures}
${SUPPORT_BILLING_PROVISION_FRAGMENT}
${billingTransferFeatures}
else
  aws iam delete-role-policy --role-name TontianOperationsRole --policy-name TontianOrganizationOperations >/dev/null 2>&1 || true
  aws iam delete-role-policy --role-name TontianOrganizationAutomationRole --policy-name TontianOrganizationAutomationPolicy >/dev/null 2>&1 || true
  aws iam delete-role-policy --role-name TontianOrganizationAutomationRole --policy-name TontianMfaRecoveryPolicy >/dev/null 2>&1 || true
  aws iam delete-role-policy --role-name TontianOrganizationAutomationRole --policy-name TontianSupportBillingPolicy >/dev/null 2>&1 || true
  echo "已跳过：OU、成员账号移动、Billing Conductor、集中 Root 管理及成员账号邮箱管理"
fi

echo "账号接入完成：$CURRENT_ACCOUNT_ID（模式：$ACCOUNT_MODE）"`;const bytes=new TextEncoder().encode(script);let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);const encoded=btoa(binary);return `printf '%s' '${encoded}' | base64 -d > /tmp/tontian-account-setup.sh && bash /tmp/tontian-account-setup.sh`;}

function buildApnApiProvisionCommand(){const script=`set -e

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

OPS_ACCOUNT_ID="${OPS_ACCOUNT_ID}"
LEGACY_OPS_ACCOUNT_ID="${LEGACY_OPS_ACCOUNT_ID}"
CURRENT_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

if [ "$CURRENT_ACCOUNT_ID" = "$OPS_ACCOUNT_ID" ] || [ "$CURRENT_ACCOUNT_ID" = "$LEGACY_OPS_ACCOUNT_ID" ]; then
  echo "错误：不能在运维账号执行，请在 APN 账号中执行"
  exit 1
fi

cat >/tmp/tontian-apn-api-trust.json <<EOF_TRUST
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["arn:aws:iam::\${OPS_ACCOUNT_ID}:role/TontianConsoleBrokerRole","arn:aws:iam::\${LEGACY_OPS_ACCOUNT_ID}:role/TontianConsoleBrokerRole"]},"Action":"sts:AssumeRole"}]}
EOF_TRUST

if aws iam get-role --role-name TontianOperationsRole >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name TontianOperationsRole --policy-document file:///tmp/tontian-apn-api-trust.json
else
  aws iam create-role --role-name TontianOperationsRole --max-session-duration 3600 --assume-role-policy-document file:///tmp/tontian-apn-api-trust.json
fi

for policy in \
  arn:aws:iam::aws:policy/ReadOnlyAccess \
  arn:aws:iam::aws:policy/job-function/Billing \
  arn:aws:iam::aws:policy/AWSAccountManagementReadOnlyAccess \
  arn:aws:iam::aws:policy/AWSCloudShellFullAccess \
  arn:aws:iam::aws:policy/job-function/Billing \
  arn:aws:iam::aws:policy/AWSSupportAccess \
  arn:aws:iam::aws:policy/AWSSupportAccess \
  arn:aws:iam::aws:policy/SecurityAudit \
  arn:aws:iam::aws:policy/AWSPartnerCentralFullAccess \
  arn:aws:iam::aws:policy/AWSMarketplaceSellerFullAccess; do
  aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn "$policy"
done

cat >/tmp/tontian-billing-preferences.json <<'EOF_BILLING_PREFERENCES'
{"Version":"2012-10-17","Statement":[{"Sid":"ManageBillingPreferences","Effect":"Allow","Action":["billing:Get*","billing:List*","billing:Update*"],"Resource":"*"}]}
EOF_BILLING_PREFERENCES
aws iam put-role-policy --role-name TontianOperationsRole --policy-name TontianBillingPreferences --policy-document file:///tmp/tontian-billing-preferences.json

aws iam delete-role-policy --role-name TontianOperationsRole --policy-name TontianOrganizationOperations >/dev/null 2>&1 || true
aws iam delete-role-policy --role-name TontianOperationsRole --policy-name TontianPartnerCentralApiReadOnly >/dev/null 2>&1 || true

echo "APN 账号接入完成：$CURRENT_ACCOUNT_ID"
echo "已开通 Partner Central、Marketplace、账单与成本管理、Support、CloudShell、安全审计及其他服务只读权限"
echo "未检查或调用 AWS Organizations，也未授予云资源创建权限"
echo "如果账单页面仍提示拒绝，请使用 Root 在账单账户设置中开启 IAM 用户和角色访问"`;const bytes=new TextEncoder().encode(script);let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);const encoded=btoa(binary);return `printf '%s' '${encoded}' | base64 -d > /tmp/tontian-apn-account-setup.sh && bash /tmp/tontian-apn-account-setup.sh`;}
