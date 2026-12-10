import type { Permission } from '@stayops/domain';
import { describe, expect, it } from 'vitest';
import { settingsSections } from '../src/lib/settings-sections';

const as = (granted: Permission[]) => (p: Permission) => granted.includes(p);

describe('the settings hub', () => {
  it('lists property, taxes, users and roles, channels and subscription for an owner', () => {
    expect(settingsSections(as(['property.read', 'tax.manage', 'distribution.read'])).map((s) => s.key)).toEqual(['property', 'taxes', 'users', 'channels', 'subscription']);
  });
  it('links only sections that have a page, and says so for the rest', () => {
    const sections = settingsSections(as(['property.read', 'distribution.read']));
    expect(sections.filter((s) => s.href).map((s) => s.href)).toEqual(['/settings/taxes', '/settings/channels']);
    expect(sections.find((s) => s.key === 'subscription')?.summary).toMatch(/not set up/);
  });
  it('hides channels from someone who cannot read them, and tells them who changes taxes', () => {
    const sections = settingsSections(as(['property.read']));
    expect(sections.map((s) => s.key)).not.toContain('channels');
    expect(sections.find((s) => s.key === 'taxes')?.summary).toMatch(/Only the owner or accountant/);
  });
});
