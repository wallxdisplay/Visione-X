import { collection, limit, orderBy, query, where } from 'firebase/firestore';
import { Button, Dialog, PageHeader, SelectField, Spinner, StatusChip } from '@wallx-play/ui';
import { hasPlatformPermission, paths, type AccountDoc, type Brand, type BrandTarget, type OrgDoc } from '@wallx-play/shared';
import { ArrowLeft, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../auth/AuthProvider';
import { BrandEditor } from '../../brand/BrandEditor';
import { db } from '../../lib/firebase';
import { useDoc, useQueryData } from '../../lib/hooks';
import './admin.css';

type Kind = 'reseller' | 'org';

interface Client {
  target: BrandTarget;
  owner: string;
  kind: Kind;
}

interface Row extends Client {
  key: string;
  brand: Brand | null;
  enabled: boolean;
}

/**
 * Super Admin → White label setup: every brand, and the whole setup of each client in one place
 * (the switch, names, logo, colour, contacts, the "Powered by" credit and web addresses).
 */
export function AdminWhiteLabel() {
  const { t } = useTranslation();
  const { platformRole } = useAuth();
  const accounts = useQueryData<AccountDoc>('admin:whiteLabelAccounts', () => query(collection(db, 'accounts'), limit(500)));
  const orgs = useQueryData<OrgDoc>('admin:brandedOrgs', () => query(collection(db, 'orgs'), where('brand', '!=', null), limit(500)));
  const [editing, setEditing] = useState<Client | null>(null);
  const [choosing, setChoosing] = useState(false);

  const rows = useMemo<Row[]>(
    () =>
      [
        ...accounts.data
          .filter((a) => a.whiteLabel || a.brand)
          .map((a) => ({ key: `a:${a.id}`, target: { kind: 'account' as const, accountId: a.id }, owner: a.name, kind: 'reseller' as const, brand: a.brand ?? null, enabled: !!a.whiteLabel })),
        // An organization's brand also shows when its plan includes white label; the switch is what staff set here.
        ...orgs.data.map((o) => ({ key: `o:${o.id}`, target: { kind: 'org' as const, orgId: o.id }, owner: o.name, kind: 'org' as const, brand: o.brand ?? null, enabled: !!o.whiteLabel })),
      ].sort((a, b) => a.owner.localeCompare(b.owner)),
    [accounts.data, orgs.data],
  );
  const canEdit = (kind: Kind) => hasPlatformPermission(platformRole, kind === 'org' ? 'org.limits.edit' : 'account.manage');

  if (editing) return <Setup client={editing} onBack={() => setEditing(null)} />;

  return (
    <>
      <PageHeader
        title={t('nav.admin.whiteLabel')}
        description={t('adminWhiteLabel.description')}
        actions={
          canEdit('reseller') || canEdit('org') ? (
            <Button variant="primary" style={{ whiteSpace: 'nowrap' }} onClick={() => setChoosing(true)}>
              <Plus size={16} aria-hidden /> {t('adminWhiteLabel.newSetup')}
            </Button>
          ) : null
        }
      />
      <div className="wxp-table-wrap">
        <table className="wxp-table">
          <thead>
            <tr>
              <th>{t('adminWhiteLabel.brand')}</th>
              <th>{t('adminWhiteLabel.owner')}</th>
              <th>{t('adminWhiteLabel.status')}</th>
              <th>{t('adminWhiteLabel.domains')}</th>
              <th aria-label={t('common.actions')} />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>
                  <span className="brand-cell">
                    {r.brand?.logo ? <img src={r.brand.logo} alt="" /> : <span className="brand-cell__swatch" style={{ background: r.brand?.primaryColor ?? 'transparent' }} />}
                    <strong>{r.brand?.name ?? t('adminWhiteLabel.notSetUp')}</strong>
                  </span>
                </td>
                <td>
                  {r.owner}
                  <div className="wxp-muted">{t(`adminWhiteLabel.kinds.${r.kind}`)}</div>
                </td>
                <td>
                  <StatusChip tone={r.enabled ? 'success' : 'neutral'}>{t(r.enabled ? 'adminWhiteLabel.on' : 'adminWhiteLabel.off')}</StatusChip>
                </td>
                <td>{r.brand?.domains.length ? r.brand.domains.map((d) => <div key={d}><code>{d}</code></div>) : '—'}</td>
                <td className="wxp-actions">
                  {canEdit(r.kind) ? (
                    <Button size="sm" variant="tertiary" onClick={() => setEditing(r)}>
                      {t('adminWhiteLabel.setUp')}
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && !accounts.loading && !orgs.loading ? <p className="wxp-muted">{t('adminWhiteLabel.none')}</p> : null}
      <section className="wxp-card help__section" style={{ marginTop: 24 }}>
        <h2 className="section-title">{t('adminWhiteLabel.stepsTitle')}</h2>
        <ol className="steps">
          <li>{t('adminWhiteLabel.step1')}</li>
          <li>{t('adminWhiteLabel.step2')}</li>
          <li>{t('adminWhiteLabel.step3')}</li>
          <li>{t('adminWhiteLabel.step4')}</li>
        </ol>
        <p className="wxp-muted">{t('adminWhiteLabel.limits')}</p>
      </section>
      {choosing ? (
        <ChooseClient
          accounts={accounts.data}
          kinds={(['reseller', 'org'] as const).filter(canEdit)}
          onClose={() => setChoosing(false)}
          onChoose={(c) => {
            setChoosing(false);
            setEditing(c);
          }}
        />
      ) : null}
    </>
  );
}

/** The whole setup of one client. */
function Setup({ client, onBack }: { client: Client; onBack: () => void }) {
  const { t } = useTranslation();
  const t0 = client.target;
  const doc = useDoc<AccountDoc | OrgDoc>(t0.kind === 'org' ? paths.org(t0.orgId) : paths.account(t0.accountId));
  const current = doc.data?.brand ?? null;
  return (
    <>
      <p>
        <Button size="sm" variant="tertiary" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden /> {t('adminWhiteLabel.back')}
        </Button>
      </p>
      <PageHeader title={t('adminWhiteLabel.setupFor', { name: client.owner })} description={t(client.kind === 'org' ? 'adminWhiteLabel.orgNote' : 'adminWhiteLabel.resellerNote')} />
      {doc.loading ? (
        <Spinner label={t('common.loading')} />
      ) : (
        <div className="wxp-card">
          {/* A client that was never set up starts switched on. */}
          <BrandEditor key={current?.updatedAt ?? 0} target={t0} current={current} staff={{ enabled: current ? doc.data?.whiteLabel === true : true }} />
        </div>
      )}
      <p className="wxp-muted" style={{ marginTop: 16 }}>
        {t('adminWhiteLabel.limits')}
      </p>
    </>
  );
}

/** New setup: pick the reseller or the organization to brand. */
function ChooseClient({ accounts, kinds, onClose, onChoose }: { accounts: AccountDoc[]; kinds: Kind[]; onClose: () => void; onChoose: (c: Client) => void }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<Kind>(kinds[0] ?? 'reseller');
  const [id, setId] = useState('');
  const orgs = useQueryData<OrgDoc>('admin:whiteLabelOrgChoices', () => query(collection(db, 'orgs'), orderBy('name'), limit(500)));
  const options = (kind === 'org' ? orgs.data : accounts)
    .map((d) => ({ value: d.id, label: d.name }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const chosen = options.find((o) => o.value === id);

  return (
    <Dialog
      open
      title={t('adminWhiteLabel.chooseTitle')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            disabled={!chosen}
            onClick={() => chosen && onChoose({ kind, owner: chosen.label, target: kind === 'org' ? { kind: 'org', orgId: chosen.value } : { kind: 'account', accountId: chosen.value } })}
          >
            {t('adminWhiteLabel.continue')}
          </Button>
        </>
      }
    >
      <div className="wxp-form">
        <SelectField
          label={t('adminWhiteLabel.clientKind')}
          value={kind}
          options={kinds.map((k) => ({ value: k, label: t(`adminWhiteLabel.kinds.${k}`) }))}
          onChange={(e) => {
            setKind(e.target.value as Kind);
            setId('');
          }}
        />
        <SelectField
          label={t('adminWhiteLabel.client')}
          hint={t(kind === 'org' ? 'adminWhiteLabel.orgNote' : 'adminWhiteLabel.resellerNote')}
          value={id}
          options={[{ value: '', label: t('adminWhiteLabel.chooseOne') }, ...options]}
          onChange={(e) => setId(e.target.value)}
        />
      </div>
    </Dialog>
  );
}
