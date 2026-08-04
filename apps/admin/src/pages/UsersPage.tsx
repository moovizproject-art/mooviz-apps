import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import CsvExport from '../components/CsvExport';
import DataTable, { type Column } from '../components/DataTable';
import UserAvatar from '../components/UserAvatar';
import ConfirmDialog from '../components/ConfirmDialog';
import { useUsers } from '../hooks/useFirestore';
import { useI18n } from '../i18n/I18nContext';
import { adminCreateUser, type AppUser, type UserRole, type UserStatus, type KycStatus } from '../services/users';

const kycBadgeClass: Record<KycStatus | 'none', string> = {
  none: 'bg-gray-100 text-gray-400',
  pending: 'bg-yellow-100 text-yellow-800',
  approved: 'bg-green-100 text-green-800',
  rejected: 'bg-red-100 text-red-800',
};

const statusBadgeClass: Record<UserStatus, string> = {
  active: 'bg-green-100 text-green-800',
  suspended: 'bg-yellow-100 text-yellow-800',
  blocked: 'bg-red-100 text-red-800',
  pending_kyc: 'bg-blue-100 text-blue-800',
};

// "userType" combines role + driverUnlocked into a meaningful admin filter:
// 'sender'         = role === 'sender' (server-side)
// 'driver'         = driverUnlocked === true (client-side: KYC-approved drivers)
// 'pending_review' = kycStatus === 'pending' (submitted docs, awaiting review)
type UserTypeFilter = '' | 'sender' | 'driver' | 'pending_review';

export default function UsersPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [userTypeFilter, setUserTypeFilter] = useState<UserTypeFilter>('');
  const [statusFilter, setStatusFilter] = useState<UserStatus | ''>('');
  const [kycFilter, setKycFilter] = useState<KycStatus | ''>('');
  const [phoneUnverifiedFilter, setPhoneUnverifiedFilter] = useState(false);
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [createUserForm, setCreateUserForm] = useState({ fullName: '', email: '', phone: '', city: '', role: 'sender' as 'sender' | 'driver' });
  const [createUserError, setCreateUserError] = useState<string | null>(null);
  const [createUserLoading, setCreateUserLoading] = useState(false);
  // Set after a successful create — keeps the dialog open so the admin can read
  // and copy the temporary password before it's gone (it is never retrievable later).
  const [createdCredentials, setCreatedCredentials] = useState<{ email: string; tempPassword: string } | null>(null);

  function closeAndResetCreateUser() {
    setShowCreateUser(false);
    setCreateUserForm({ fullName: '', email: '', phone: '', city: '', role: 'sender' });
    setCreateUserError(null);
    setCreatedCredentials(null);
  }

  async function handleCreateUser() {
    // Second click (after success) is the "Done" acknowledgement — close and reset.
    if (createdCredentials) {
      closeAndResetCreateUser();
      return;
    }
    setCreateUserLoading(true);
    setCreateUserError(null);
    try {
      const { tempPassword } = await adminCreateUser(createUserForm);
      setCreatedCredentials({ email: createUserForm.email.trim(), tempPassword });
    } catch (err) {
      setCreateUserError(err instanceof Error ? err.message : 'Failed to create user');
    } finally {
      setCreateUserLoading(false);
    }
  }

  // Map the userType selection to actual query params
  const roleParam: UserRole | undefined =
    userTypeFilter === 'sender' ? 'sender' : undefined;
  const driverUnlockedParam = userTypeFilter === 'driver' ? true : undefined;
  const kycStatusParam: KycStatus | undefined =
    userTypeFilter === 'pending_review' ? 'pending' : (kycFilter || undefined);

  const { data: users, isLoading } = useUsers({
    role: roleParam,
    status: statusFilter || undefined,
    kycStatus: kycStatusParam,
    driverUnlocked: driverUnlockedParam,
    phoneUnverified: phoneUnverifiedFilter || undefined,
  });

  const columns: Column<AppUser>[] = [
    {
      key: 'fullName',
      label: t('users.user'),
      render: (user) => (
        <UserAvatar name={user.fullName || user.displayName} photoURL={user.photoURL} role={user.role} />
      ),
    },
    {
      key: 'email',
      label: t('users.email'),
      sortable: true,
    },
    {
      key: 'phone',
      label: t('users.phone'),
    },
    {
      key: 'kycStatus',
      label: t('users.kyc'),
      render: (user) => {
        const status = user.kycStatus ?? 'none';
        const label = status === 'none' ? '—' : status === 'pending' ? '⏳ ממתין לאישור' : status;
        return (
          <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${kycBadgeClass[status]}`}>
            {label}
          </span>
        );
      },
    },
    {
      key: 'activeMode',
      label: 'תפקיד',
      render: (user) => (
        <div className="flex flex-wrap gap-1">
          {user.driverUnlocked && (
            <span className="inline-flex rounded-full px-2 py-0.5 text-xs font-medium bg-green-100 text-green-700">
              נהג ✓
            </span>
          )}
          {user.phoneVerification?.status === 'skipped' && (
            <span className="inline-flex rounded-full px-2 py-0.5 text-xs font-medium bg-orange-100 text-orange-700">
              טלפון לא מאומת
            </span>
          )}
          <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
            user.activeMode === 'driver'
              ? 'bg-green-50 text-green-600'
              : user.activeMode === 'sender'
                ? 'bg-blue-100 text-blue-700'
                : 'bg-gray-100 text-gray-500'
          }`}>
            {user.activeMode === 'driver' ? 'נהג (פעיל)' : user.activeMode === 'sender' ? 'שולח' : user.role}
          </span>
        </div>
      ),
    },
    {
      key: 'status',
      label: t('users.status'),
      render: (user) => (
        <span
          className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${statusBadgeClass[user.status]}`}
        >
          {user.status.replace('_', ' ')}
        </span>
      ),
    },
    {
      key: 'createdAt',
      label: t('users.joined'),
      sortable: true,
      render: (user) => (
        <span className="text-sm text-gray-500">
          {user.createdAt ? format(user.createdAt.toDate(), 'MMM d, yyyy') : '-'}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <h2 className="text-2xl font-bold text-gray-900">{t('users.title')}</h2>
          <p className="mt-1 text-sm text-gray-500">{t('users.subtitle')}</p>
        </div>
        <button
          onClick={() => setShowCreateUser(true)}
          className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700"
        >
          + Create User
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-3 items-center">
        {/* User-type quick filter — replaces the broken role dropdown */}
        <select
          value={userTypeFilter}
          onChange={(e) => {
            setUserTypeFilter(e.target.value as UserTypeFilter);
            // Clear KYC dropdown when switching to pending_review (it's built-in)
            if (e.target.value === 'pending_review') setKycFilter('');
          }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
        >
          <option value="">כל המשתמשים</option>
          <option value="sender">שולחים בלבד</option>
          <option value="driver">נהגים מאושרים (KYC ✓)</option>
          <option value="pending_review">⏳ ממתינים לאישור KYC</option>
        </select>

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as UserStatus | '')}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
        >
          <option value="">{t('users.allStatuses')}</option>
          <option value="active">{t('users.active')}</option>
          <option value="suspended">{t('users.suspended')}</option>
          <option value="blocked">{t('users.blocked')}</option>
        </select>

        {/* KYC filter — hidden when userType=pending_review (already implied) */}
        {userTypeFilter !== 'pending_review' && (
          <select
            value={kycFilter}
            onChange={(e) => setKycFilter(e.target.value as KycStatus | '')}
            className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
          >
            <option value="">{t('users.allKyc')}</option>
            <option value="pending">ממתין (הגיש מסמכים)</option>
            <option value="approved">{t('users.approved')}</option>
            <option value="rejected">{t('users.rejected')}</option>
          </select>
        )}

        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input
            type="checkbox"
            checked={phoneUnverifiedFilter}
            onChange={(e) => setPhoneUnverifiedFilter(e.target.checked)}
          />
          טלפון לא מאומת
        </label>

        {(userTypeFilter || statusFilter || kycFilter || phoneUnverifiedFilter) && (
          <button
            onClick={() => {
              setUserTypeFilter('');
              setStatusFilter('');
              setKycFilter('');
              setPhoneUnverifiedFilter(false);
            }}
            className="rounded-lg px-3 py-2 text-sm font-medium text-gray-500 hover:text-gray-700"
          >
            {t('users.clearFilters')}
          </button>
        )}

        {/* Live count */}
        {!isLoading && users && (
          <span className="text-sm text-gray-400">{users.length} משתמשים</span>
        )}
      </div>

      <CsvExport
        data={users ?? []}
        columns={[
          { key: 'fullName', label: 'שם' },
          { key: 'email', label: 'אימייל' },
          { key: 'phone', label: 'טלפון' },
          { key: 'role', label: 'תפקיד' },
          { key: 'completedDeliveries', label: 'משלוחים' },
        ]}
        filename="mooviz-users"
      />

      <DataTable
        columns={columns}
        data={users ?? []}
        keyField="id"
        onRowClick={(user) => navigate(`/users/${user.id}`)}
        searchable
        searchFields={['fullName', 'displayName', 'email', 'phone']}
        loading={isLoading}
        emptyMessage={t('users.noUsers')}
      />

      <ConfirmDialog
        open={showCreateUser}
        onClose={closeAndResetCreateUser}
        onConfirm={handleCreateUser}
        title={createdCredentials ? 'User Created' : 'Create User'}
        message={
          createdCredentials
            ? 'Share these sign-in details with the user. The temporary password is shown only once.'
            : "Create a full account on behalf of a user who can't register themselves."
        }
        confirmLabel={createdCredentials ? 'Done' : 'Create'}
        cancelLabel={createdCredentials ? 'Close' : 'Cancel'}
        variant="info"
        loading={createUserLoading}
      >
        {createdCredentials ? (
          <div className="mt-3 space-y-2 rounded border border-green-300 bg-green-50 p-3">
            <p className="text-sm text-gray-700">
              Email: <span className="font-mono font-semibold">{createdCredentials.email}</span>
            </p>
            <p className="text-sm text-gray-700">
              Temporary password:{' '}
              <span className="select-all font-mono font-semibold">{createdCredentials.tempPassword}</span>
            </p>
            <button
              type="button"
              className="rounded border border-gray-300 bg-white px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
              onClick={() =>
                navigator.clipboard?.writeText(
                  `${createdCredentials.email} / ${createdCredentials.tempPassword}`,
                )
              }
            >
              Copy
            </button>
            <p className="text-xs text-gray-600">
              Send this to the user by phone or WhatsApp — they sign in with email + password and can
              change it afterwards.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {createUserError && <p className="text-sm text-red-600">{createUserError}</p>}
            <input
              className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
              placeholder="Full name"
              value={createUserForm.fullName}
              onChange={(e) => setCreateUserForm({ ...createUserForm, fullName: e.target.value })}
            />
            <input
              className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
              type="email"
              placeholder="Email"
              value={createUserForm.email}
              onChange={(e) => setCreateUserForm({ ...createUserForm, email: e.target.value })}
            />
            <input
              className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
              placeholder="+972501234567"
              value={createUserForm.phone}
              onChange={(e) => setCreateUserForm({ ...createUserForm, phone: e.target.value })}
            />
            <input
              className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
              placeholder="City"
              value={createUserForm.city}
              onChange={(e) => setCreateUserForm({ ...createUserForm, city: e.target.value })}
            />
            <select
              className="w-full rounded border border-gray-300 px-3 py-2 text-sm"
              value={createUserForm.role}
              onChange={(e) => setCreateUserForm({ ...createUserForm, role: e.target.value as 'sender' | 'driver' })}
            >
              <option value="sender">Sender</option>
              <option value="driver">Driver</option>
            </select>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
