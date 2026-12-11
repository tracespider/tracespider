import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { newApp, setupOwner, type App, type Client } from './helpers.js';

const SCIM = 'application/scim+json';

describe('SCIM provisioning', () => {
  let app: App;
  let owner: Client;
  let token = '';
  const scim = async (method: string, url: string, body?: unknown, bearer = token) => {
    const response = await app.inject({
      method: method as 'GET', url: `/scim/v2${url}`,
      headers: { host: 'tracespider.test', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { 'content-type': SCIM }) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.statusCode, body: response.body ? response.json() : undefined, headers: response.headers };
  };
  const users = async () => (await owner.request('GET', '/api/v1/users')).body.users as Array<{ id: string; email: string; role: string; disabled: boolean; name: string }>;
  const patch = (Operations: unknown[]) => ({ schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations });

  before(async () => {
    app = await newApp({ publicUrl: 'https://errors.example.com' });
    owner = await setupOwner(app);
  });
  after(async () => { await app.close(); });

  it('is off until an owner creates a token', async () => {
    assert.equal((await scim('GET', '/Users', undefined, 'tss_guess')).status, 401);
    assert.deepEqual((await owner.request('GET', '/api/v1/instance/scim')).body, { enabled: false, createdAt: null, baseUrl: 'https://errors.example.com/scim/v2' });
    const created = await owner.request('POST', '/api/v1/instance/scim/token');
    assert.equal(created.status, 201);
    token = created.body.token;
    assert.match(token, /^tss_[\w-]{43}$/);
    assert.equal((await owner.request('GET', '/api/v1/instance/scim')).body.enabled, true);

    const denied = await scim('GET', '/Users', undefined, '');
    assert.equal(denied.status, 401);
    assert.equal(denied.headers['www-authenticate'], 'Bearer realm="TraceSpider SCIM"');
    assert.deepEqual(denied.body, { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '401', detail: 'A valid SCIM bearer token is required' });
    assert.equal((await scim('GET', '/Users', undefined, `${token}x`)).status, 401);
    const config = await scim('GET', '/ServiceProviderConfig');
    assert.equal(config.status, 200);
    assert.match(String(config.headers['content-type']), /^application\/scim\+json/);
    assert.equal(config.body.patch.supported, true);
    assert.deepEqual((await scim('GET', '/ResourceTypes')).body.Resources.map((type: { id: string }) => type.id), ['User', 'Group']);
    assert.equal((await scim('GET', '/Schemas/urn:ietf:params:scim:schemas:core:2.0:User')).body.name, 'User');
  });

  it('provisions and deprovisions accounts the way Okta does', async () => {
    const lookup = await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "alice@example.com"')}&startIndex=1&count=2`);
    assert.deepEqual(lookup.body, { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] });
    const created = await scim('POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'alice@example.com', externalId: '00u1okta',
      name: { givenName: 'Alice', familyName: 'Liddell' }, emails: [{ primary: true, value: 'Alice@Example.com', type: 'work' }], active: true,
    });
    assert.equal(created.status, 201);
    assert.equal(created.headers.location, `https://errors.example.com/scim/v2/Users/${created.body.id}`);
    assert.equal(created.body.userName, 'alice@example.com');
    assert.equal(created.body.displayName, 'Alice Liddell');
    assert.deepEqual(created.body.roles, [{ value: 'viewer', primary: true }], 'new accounts are viewers unless a role is sent');
    assert.equal(created.body.externalId, '00u1okta');
    const found = await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "ALICE@example.com"')}`);
    assert.equal(found.body.totalResults, 1, 'userName matches case-insensitively');

    const id = created.body.id;
    const deactivated = await scim('PATCH', `/Users/${id}`, patch([{ op: 'replace', value: { active: false } }]));
    assert.equal(deactivated.status, 200);
    assert.equal(deactivated.body.active, false);
    assert.equal((await users()).find((user) => user.id === id)?.disabled, true);
    const reactivated = await scim('PUT', `/Users/${id}`, { userName: 'alice@example.com', emails: [{ value: 'alice@example.com', primary: true }], displayName: 'Alice L.', roles: [{ value: 'member' }], active: true });
    assert.equal(reactivated.body.active, true);
    assert.equal(reactivated.body.displayName, 'Alice L.');
    assert.equal(reactivated.body.roles[0].value, 'member');
    assert.equal(reactivated.body.externalId, undefined, 'PUT replaces the resource, so an omitted externalId is cleared');
  });

  it('handles Entra ID requests: UPN user names, string booleans, and attribute paths', async () => {
    const created = await scim('POST', '/Users', {
      userName: 'bob@corp.onmicrosoft.com', externalId: 'e-bob', displayName: 'Bob Builder', active: 'True',
      emails: [{ type: 'work', value: 'bob@example.com', primary: true }], roles: [{ primary: 'True', value: 'Admin' }],
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.emails[0].value, 'bob@example.com');
    assert.equal(created.body.roles[0].value, 'admin');
    assert.equal((await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "bob@corp.onmicrosoft.com"')}`)).body.Resources[0].id, created.body.id);
    assert.equal((await scim('GET', `/Users?filter=${encodeURIComponent('externalId eq "e-bob"')}`)).body.totalResults, 1);
    const updated = await scim('PATCH', `/Users/${created.body.id}`, patch([
      { op: 'Replace', path: 'emails[type eq "work"].value', value: 'robert@example.com' },
      { op: 'Replace', path: 'name.givenName', value: 'Robert' },
      { op: 'Add', path: 'title', value: 'Engineer' },
      { op: 'Replace', path: 'active', value: 'False' },
    ]));
    assert.equal(updated.status, 200);
    assert.equal(updated.body.emails[0].value, 'robert@example.com');
    assert.equal(updated.body.displayName, 'Robert Builder', 'the family name is kept when only the given name changes');
    assert.equal(updated.body.active, false);
    const invalid = await scim('PATCH', `/Users/${created.body.id}`, patch([{ op: 'replace', path: 'roles', value: [{ value: 'owner' }] }]));
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.scimType, 'invalidValue');
  });

  it('adopts an existing account by email but never changes an owner', async () => {
    const adopted = await scim('POST', '/Users', { userName: 'owner@example.com', emails: [{ value: 'owner@example.com', primary: true }], roles: [{ value: 'viewer' }], externalId: 'okta-owner' });
    assert.equal(adopted.status, 201);
    assert.equal(adopted.body.roles[0].value, 'owner');
    assert.equal(adopted.body.externalId, 'okta-owner');
    const conflict = await scim('POST', '/Users', { userName: 'owner@example.com' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.scimType, 'uniqueness');
    const lastOwner = await scim('PATCH', `/Users/${adopted.body.id}`, patch([{ op: 'replace', path: 'active', value: false }]));
    assert.equal(lastOwner.status, 409);
    assert.equal((await scim('DELETE', `/Users/${adopted.body.id}`)).status, 409);
    assert.equal((await owner.request('GET', '/api/v1/auth/session')).body.authenticated, true, 'the owner keeps their session');
  });

  it('maps groups to teams', async () => {
    const [alice, robert] = ['alice@example.com', 'robert@example.com'].map((email) => users().then((list) => list.find((user) => user.email === email)!.id));
    const aliceId = await alice; const robertId = await robert;
    const created = await scim('POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Checkout Team', externalId: 'grp-1', members: [{ value: aliceId }, { value: 'unknown-user' }] });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.members.map((member: { value: string }) => member.value), [aliceId]);
    assert.equal((await scim('POST', '/Groups', { displayName: 'checkout team' })).status, 409);
    const id = created.body.id;
    await scim('PATCH', `/Groups/${id}`, patch([{ op: 'add', path: 'members', value: [{ value: robertId }] }]));
    const afterRemove = await scim('PATCH', `/Groups/${id}`, patch([{ op: 'remove', path: `members[value eq "${aliceId}"]` }, { op: 'replace', value: { id, displayName: 'Checkout' } }]));
    assert.deepEqual(afterRemove.body.members.map((member: { value: string }) => member.value), [robertId]);
    assert.equal(afterRemove.body.displayName, 'Checkout');
    const team = (await owner.request('GET', '/api/v1/teams')).body.teams.find((item: { id: string }) => item.id === id);
    assert.equal(team.slug, 'checkout-team', 'the slug stays when the group is renamed');
    assert.deepEqual(team.members.map((member: { email: string }) => member.email), ['robert@example.com']);
    const robertGroups = (await scim('GET', `/Users/${robertId}`)).body.groups;
    assert.deepEqual(robertGroups.map((group: { display: string }) => group.display), ['Checkout']);
    const listed = await scim('GET', `/Groups?filter=${encodeURIComponent('displayName eq "checkout"')}&excludedAttributes=members`);
    assert.equal(listed.body.totalResults, 1);
    assert.equal(listed.body.Resources[0].members, undefined);
    await scim('PATCH', `/Groups/${id}`, patch([{ op: 'Remove', path: 'members', value: [{ value: robertId }] }]));
    assert.deepEqual((await scim('GET', `/Groups/${id}`)).body.members, []);
    assert.equal((await scim('DELETE', `/Groups/${id}`)).status, 204);
    assert.equal((await scim('GET', `/Groups/${id}`)).status, 404);
  });

  it('deletes accounts, rejects unsupported filters, pages, audits, and stops when the token is revoked', async () => {
    const alice = (await users()).find((user) => user.email === 'alice@example.com')!;
    assert.equal((await scim('DELETE', `/Users/${alice.id}`)).status, 204);
    assert.equal((await scim('GET', `/Users/${alice.id}`)).status, 404);
    assert.equal((await users()).some((user) => user.id === alice.id), false);
    const filter = await scim('GET', `/Users?filter=${encodeURIComponent('title co "eng"')}`);
    assert.equal(filter.status, 400);
    assert.equal(filter.body.scimType, 'invalidFilter');
    const page = await scim('GET', '/Users?startIndex=2&count=1');
    assert.equal(page.body.totalResults, 2);
    assert.equal(page.body.startIndex, 2);
    assert.equal(page.body.Resources.length, 1);
    assert.equal((await scim('POST', '/Users', '{not json')).status, 400);
    const audit = (await owner.request('GET', '/api/v1/audit-logs')).body.entries as Array<{ actor: string; action: string }>;
    for (const action of ['scim.token_created', 'scim.user_created', 'scim.user_deactivated', 'scim.user_linked', 'scim.group_created', 'scim.group_members_changed', 'scim.user_deleted']) {
      assert.ok(audit.some((entry) => entry.action === action), `${action} is audited`);
    }
    assert.ok(audit.filter((entry) => entry.action.startsWith('scim.user')).every((entry) => entry.actor === 'scim'));
    assert.equal((await owner.request('DELETE', '/api/v1/instance/scim/token')).status, 204);
    assert.equal((await scim('GET', '/Users')).status, 401);
  });
});
