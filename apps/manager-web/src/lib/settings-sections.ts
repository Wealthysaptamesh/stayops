import type { Permission } from '@stayops/domain';

/**
 * The settings hub's sections. Each says plainly whether it can be changed here yet, so a missing feature never looks
 * like a broken link.
 */
export interface SettingsSection {
  key: 'property' | 'taxes' | 'users' | 'channels' | 'subscription';
  title: string;
  /** Where the section is managed, when it has a page. */
  href?: string;
  summary: string;
}

export function settingsSections(can: (p: Permission) => boolean): SettingsSection[] {
  const sections: SettingsSection[] = [
    { key: 'property', title: 'Property', summary: 'Name, time zone, currency and the open business date. Changing these is done by StayOps support for now.' },
    { key: 'taxes', title: 'Taxes', href: '/settings/taxes', summary: can('tax.manage') ? 'GST registration, GSTIN and room tax rates.' : 'GST registration, GSTIN and room tax rates. Only the owner or accountant can change them.' },
    { key: 'users', title: 'Users & roles', summary: 'Who can sign in and what each role can do. Adding or removing staff is done by StayOps support for now.' },
  ];
  if (can('distribution.read')) sections.push({ key: 'channels', title: 'Channels', href: '/settings/channels', summary: 'Channel connections and the updates sent to them.' });
  sections.push({ key: 'subscription', title: 'Subscription', summary: 'Billing is not set up in StayOps yet. Nothing is charged through this app.' });
  return sections;
}
