import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPage } from './page';
import { ApiError, RestClient, type FamilyRequest, type FamilySummary, type FamilyUser } from '@zekktris/client';
import {
  acceptedNotice,
  alsoSupervisedBy,
  guardiansAsking,
  isBlockedRefusal,
  requestText,
  WAITS_FOR_YOUR_GUARDIAN,
} from '../src/lib/guardians';
import { UnlessGuarded } from '../src/app/FamilyParts';

let supervision: FamilySummary;
vi.mock('../src/state/AppState', () => ({
  useAppState: () => ({
    state: { supervision, familyNudge: 0 },
    reloadSupervision: async () => undefined,
    loadDMs: async () => undefined,
  }),
}));
let rest: Record<string, (...args: never[]) => Promise<unknown>> = {};
vi.mock('../src/auth/AuthContext', () => ({ useAuth: () => ({ rest }) }));
const told: string[] = [];
vi.mock('../src/state/Toasts', () => ({ useToasts: () => ({ push: (text: string) => told.push(text) }) }));
vi.mock('../src/lib/router', () => ({ useNavigate: () => () => undefined }));

const person = (id: string, displayName: string | null = null, username = `user${id}`): FamilyUser => ({
  id,
  username,
  displayName,
  avatarUrl: null,
});
const nobody: FamilySummary = {
  restrictions: null,
  children: [],
  outgoingRequests: [],
  supervisedBy: [],
  incomingRequests: [],
};
const request = (r: Partial<FamilyRequest>): FamilyRequest => ({
  id: '1',
  type: 'guild',
  note: null,
  createdAt: '2026-12-26T00:00:00.000Z',
  child: person('1', 'Kim'),
  target: null,
  guild: null,
  inviteCode: null,
  ...r,
});

describe('what is said about guardians', () => {
  it('names the other guardians, and nobody where an older server names none', () => {
    const kim = person('1', 'Kim');
    expect(alsoSupervisedBy({ ...kim, guardians: [person('2', 'Toby')] })).toBe('Also supervised by Toby');
    expect(alsoSupervisedBy({ ...kim, guardians: [person('2')] })).toBe('Also supervised by user2');
    expect(alsoSupervisedBy({ ...kim, guardians: [] })).toBeNull();
    expect(alsoSupervisedBy(kim)).toBeNull();
  });

  it('lists who asks, each with their child', () => {
    const kim = { ...person('1'), askingGuardians: [person('3'), person('4')] };
    const lee = { ...person('2'), askingGuardians: [person('3')] };
    expect(guardiansAsking([kim, person('5'), lee]).map((x) => [x.child.id, x.asking.id])).toEqual([
      ['1', '3'],
      ['1', '4'],
      ['2', '3'],
    ]);
  });

  it('says that a yes only began the wait', () => {
    expect(acceptedNotice({ ok: true }, 'Now supervising', 'Waiting')).toBe('Now supervising');
    expect(acceptedNotice({ ok: true, waitsForGuardian: true }, 'Now supervising', 'Waiting')).toBe('Waiting');
  });

  it('says what a child asks for', () => {
    expect(requestText(request({ guild: { id: '9', name: 'Chess' } }))).toBe('wants to join “Chess”');
    expect(requestText(request({}))).toBe('wants to join a server');
    expect(requestText(request({ type: 'friend', target: person('2', 'Lee') }))).toBe('wants to add Lee');
  });

  it('knows a block from every other refusal', () => {
    expect(isBlockedRefusal(new ApiError(409, 'CONFLICT', '', { reason: 'blocked' }))).toBe(true);
    expect(isBlockedRefusal(new ApiError(409, 'CONFLICT', ''))).toBe(false);
    expect(isBlockedRefusal(new Error('blocked'))).toBe(false);
  });
});

describe('the calls', () => {
  const asked: Array<[string, string, unknown]> = [];
  beforeEach(() => {
    asked.length = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      asked.push([init.method!, new URL(url).pathname, init.body]);
      return new Response('{"ok":true}');
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lift a block only when told to, and answer who wants to be a guardian', async () => {
    const rest = new RestClient({ baseUrl: 'https://example.test', getToken: () => 't' });
    await rest.familyApproveRequest('7', { unblock: false });
    await rest.familyApproveRequest('7', { unblock: true });
    await rest.familyAllowGuardian('1', '2');
    await rest.familyDeclineGuardian('1', '2');
    await rest.familyBlockUser('1', '5');
    await rest.familyUnblockUser('1', '5');
    expect(asked).toEqual([
      ['POST', '/family/requests/7/approve', undefined],
      ['POST', '/family/requests/7/approve', '{"unblock":true}'],
      ['POST', '/family/children/1/guardians/2/accept', undefined],
      ['DELETE', '/family/children/1/guardians/2', undefined],
      ['POST', '/family/children/1/blocked-users', '{"userId":"5"}'],
      ['DELETE', '/family/children/1/blocked-users/5', undefined],
    ]);
  });
});

describe('the page', () => {
  const page = async (summary: Partial<FamilySummary>) => {
    supervision = { ...nobody, ...summary };
    const { FamilySettings } = await import('../src/app/FamilySettings');
    return renderToStaticMarkup(createElement(FamilySettings))
      .replace(/<[^>]*>/g, ' ')
      .replace(/&#x27;/g, "'")
      .replace(/\s+/g, ' ');
  };

  it('asks a guardian about another one before anything else', async () => {
    const text = await page({
      children: [
        { ...person('1', 'Kim'), guardians: [person('2', 'Ann')], askingGuardians: [person('3', 'Toby')] },
      ],
    });
    expect(text).toContain('Toby @user3 wants to supervise Kim too');
    expect(text).toContain("A guardian can read Kim's direct messages");
    expect(text).toContain('Allow Decline');
    expect(text).toContain('Also supervised by Ann');
    expect(text.indexOf('Toby')).toBeLessThan(text.indexOf('Supervise a child account Request'));
  });

  it('tells both who wait for a guardian that they do', async () => {
    expect(
      await page({ outgoingRequests: [{ ...person('1', 'Kim'), waitsForGuardian: true }, person('2', 'Lee')] }),
    ).toMatch(/Kim @user1 Waiting for a guardian of Kim to agree Cancel .*Lee @user2 Cancel/);
    const child = await page({
      isMinor: true,
      supervisedBy: [person('9', 'Ann')],
      outgoingParentRequests: [
        { ...person('3', 'Toby'), waitsForGuardian: true },
        person('child:1', 'a@example.test', 'a@example.test'),
      ],
    });
    expect(child).toContain(`Toby @user3 ${WAITS_FOR_YOUR_GUARDIAN} Cancel`);
    expect(child).toContain('a@example.test Pending Cancel');
  });

  it('has a child who has a guardian ask for no second one: the server would refuse it', async () => {
    const alone = await page({ isMinor: true });
    expect(alone).toContain("Enter a parent or guardian's email");
    expect(alone).toContain('Send invite');
    const one = await page({ isMinor: true, supervisedBy: [person('9', 'Ann')] });
    expect(one).not.toMatch(/Send invite|email and/);
    expect(one).toContain('has to send a request to your username');
    expect(one).toContain('your guardian has 30 days to agree too');
    // There is no third.
    expect(await page({ isMinor: true, supervisedBy: [person('8'), person('9')] })).not.toContain('Another');
  });

  it('is as before with a server that knows nothing of all this', async () => {
    const text = await page({ children: [person('1', 'Kim')], outgoingRequests: [person('2', 'Lee')] });
    expect(text).toContain('Kim @user1 Remove');
    expect(text).not.toMatch(/Waiting for a guardian|Also supervised|another guardian/);
  });
});

describe('the open page', () => {
  const kim = person('1', 'Kim');
  const lee = person('2', 'Lee');
  const toby = person('3', 'Toby');
  const chess = { id: '9', name: 'Chess', iconUrl: null };
  /** What was asked of the server, and what its lists hold. */
  let asked: string[];
  let requests: FamilyRequest[];
  let refuses: boolean;
  let guilds: Array<typeof chess & { blocked: boolean }>;
  let friends: Array<{ type: string; user: FamilyUser }>;
  let page: Awaited<ReturnType<typeof openPage>>;
  const settings = async () => createElement((await import('../src/app/FamilySettings')).FamilySettings);
  const open = async (summary: Partial<FamilySummary>) => {
    supervision = { ...nobody, ...summary };
    page = await openPage(await settings());
  };
  /** The summary is another one now, as after an event. */
  const becomes = async (summary: Partial<FamilySummary>) => {
    supervision = { ...nobody, ...summary };
    await page.show(await settings());
  };

  beforeEach(() => {
    asked = [];
    told.length = 0;
    requests = [];
    refuses = false;
    guilds = [];
    friends = [];
    const answers: typeof rest = {
      familyRequests: async () => ({ requests }),
      familyApproveRequest: async (id: string, { unblock }: { unblock: boolean }) => {
        asked.push(`approve ${id}${unblock ? ' and unblock' : ''}`);
        if (refuses) throw new ApiError(409, 'CONFLICT', '', { reason: 'blocked' });
      },
      familyDenyRequest: async (id: string) => asked.push(`deny ${id}`),
      familyAllowGuardian: async (child: string, who: string) => asked.push(`allow ${who} for ${child}`),
      familyRemoveLink: async (id: string) => asked.push(`remove ${id}`),
      familyBlockGuild: async (child: string, guild: string) => asked.push(`block ${guild} for ${child}`),
      familyUnblockGuild: async (child: string, guild: string) => asked.push(`unblock ${guild} for ${child}`),
      familyChildGuilds: async () => ({ guilds }),
      familyBlockUser: async (child: string, who: string) => {
        asked.push(`block person ${who} for ${child}`);
        if (refuses) throw new ApiError(404, 'NOT_FOUND', 'User not found');
      },
      familyUnblockUser: async (child: string, who: string) => asked.push(`unblock person ${who} for ${child}`),
      familyChildFriends: async () => ({ relationships: friends }),
    };
    // Everything else on the child's page is still loading.
    rest = new Proxy(answers, { get: (known, name: string) => known[name] ?? (() => new Promise(() => {})) });
  });
  afterEach(async () => {
    await page.close();
    vi.unstubAllGlobals();
  });

  it('asks before a yes lifts a block, and only then lifts it', async () => {
    requests = [request({ guild: chess, isBlocked: true })];
    await open({ children: [kim] });
    expect(page.text()).toContain('Kim wants to join “Chess” Blocked Approve');
    await page.press('Approve');
    expect(asked).toEqual([]);
    expect(page.text()).toContain('This is blocked for Kim. Allow it anyway?');
    await page.press('Cancel');
    expect(page.text()).not.toContain('Allow it anyway?');
    await page.press('Approve');
    await page.press('Unblock and allow');
    expect(asked).toEqual(['approve 1 and unblock']);
    expect(page.text()).not.toMatch(/Chess|Allow it anyway/);
  });

  it('asks the same when it was blocked after the list was loaded', async () => {
    requests = [request({ guild: chess })];
    await open({ children: [kim] });
    expect(page.text()).not.toContain('Blocked');
    refuses = true;
    await page.press('Approve');
    expect(page.text()).toMatch(/“Chess” Blocked .*Allow it anyway\?/);
    expect(told).toEqual([]);
    refuses = false;
    await page.press('Unblock and allow');
    expect(asked).toEqual(['approve 1', 'approve 1 and unblock']);
    expect(told).toEqual(['Approved']);
  });

  it('loads the requests anew after the page of the child', async () => {
    requests = [request({ guild: chess, isBlocked: true })];
    guilds = [{ ...chess, blocked: true }];
    await open({ children: [kim] });
    page.has('button')!.props.onClick!({});
    await page.settle();
    expect(page.text()).toContain('Chess Blocked Unblock');
    guilds = [];
    requests = [request({ guild: chess })];
    await page.press('Unblock');
    expect(asked).toEqual(['unblock 9 for 1']);
    expect(page.text()).not.toContain('Chess');
    await page.press('Back');
    expect(page.text()).toContain('Kim wants to join “Chess” Approve');
  });

  it('asks before a block', async () => {
    guilds = [{ ...chess, blocked: false }];
    await open({ children: [kim] });
    page.has('button')!.props.onClick!({});
    await page.settle();
    await page.press('Block');
    expect(asked).toEqual([]);
    expect(page.text()).toContain('Unless they own it, Kim leaves this server');
    guilds = [{ ...chess, blocked: true }];
    await page.press('Block');
    expect(asked).toEqual(['block 9 for 1']);
    expect(page.text()).toContain('Chess Blocked Unblock');
  });

  it('takes back what the child has blocked, and asks before it blocks a friend', async () => {
    friends = [
      { type: 'blocked', user: lee },
      { type: 'friend', user: toby },
    ];
    await open({ children: [kim] });
    page.has('button')!.props.onClick!({});
    await page.settle();
    await page.press('Unblock');
    expect(asked).toEqual(['unblock person 2 for 1']);
    expect(page.text()).not.toContain('Lee');

    await page.press('Block');
    expect(asked).toHaveLength(1);
    expect(page.text()).toContain('Block Toby for Kim?');
    await page.press('Block');
    expect(asked[1]).toBe('block person 3 for 1');
    expect(page.text()).toContain('Unblock');
    expect(page.text()).not.toContain('Block Toby for Kim?');
  });

  it('leaves a friend a friend when the block is refused', async () => {
    friends = [{ type: 'friend', user: toby }];
    refuses = true;
    await open({ children: [kim] });
    page.has('button')!.props.onClick!({});
    await page.settle();
    await page.press('Block');
    await page.press('Block');
    expect(asked).toEqual(['block person 3 for 1']);
    expect(told).toContain('User not found');
    expect(page.text()).not.toContain('Unblock');
  });

  it('shows the requests of a child who comes, and none of one who leaves', async () => {
    await open({ children: [lee] });
    requests = [request({ guild: chess })];
    await becomes({ children: [lee, kim] });
    expect(page.text()).toContain('Kim wants to join “Chess”');
    requests = [];
    await becomes({ children: [lee] });
    expect(page.text()).not.toContain('Chess');
  });

  it('forgets the question about a guardian who no longer waits', async () => {
    await open({ children: [{ ...kim, askingGuardians: [toby] }] });
    await page.press('Allow');
    expect(page.text()).toContain('Let Toby supervise Kim?');
    await becomes({ children: [kim] });
    expect(page.text()).not.toContain('Let Toby');
    await becomes({ children: [{ ...kim, askingGuardians: [toby, lee] }] });
    expect(page.text()).toMatch(/Toby @ ?user3 wants to supervise/);
    expect(page.text()).not.toContain('Let Toby');
    await page.press('Allow');
    await page.press('Allow');
    expect(asked).toEqual(['allow 2 for 1']);
  });

  it('keeps the keyboard in the question, and gives it back', async () => {
    await open({ children: [{ ...kim, askingGuardians: [toby] }] });
    await page.press('Allow');
    expect(page.has('alertdialog')!.attributes['aria-modal']).toBe('true');
    const seen = [page.focused()];
    for (const more of [{}, {}, { shiftKey: true }]) {
      await page.key('Tab', more);
      seen.push(page.focused());
    }
    expect(seen).toEqual(['Cancel', 'Allow', 'Cancel', 'Allow']);
    await page.key('Escape');
    expect(page.has('alertdialog')).toBeUndefined();
    expect(page.focused()).toBe('Allow');
  });

  it('opens the child only with a key on the row, not on the button in it', async () => {
    await open({ children: [kim] });
    const row = page.has('button')!;
    const press = async (target: unknown) => {
      let stopped = false;
      row.props.onKeyDown!({ key: 'Enter', target, currentTarget: row, preventDefault: () => (stopped = true) });
      await page.settle();
      return stopped;
    };
    expect(await press(page.button('Remove'))).toBe(false);
    expect(page.text()).toContain('Children you supervise');
    expect(await press(row)).toBe(true);
    expect(page.text()).not.toContain('Children you supervise');
  });
});

describe('taking a block back', () => {
  const nobody: FamilySummary['supervisedBy'] = [];
  const guardian = { id: '9', username: 'kim', displayName: 'Kim', avatarUrl: null } as FamilyUser;
  const shown = (supervision: FamilySummary | null) =>
    renderToStaticMarkup(createElement(UnlessGuarded, { supervision, children: createElement('button', null, 'Unblock') }));

  it('is for whoever has no guardian, also before that is known', () => {
    expect(shown(null)).toBe('<button>Unblock</button>');
    expect(shown({ supervisedBy: nobody } as FamilySummary)).toBe('<button>Unblock</button>');
  });

  it('is the guardian\'s for a child, and the child reads why', () => {
    const page = shown({ supervisedBy: [guardian] } as FamilySummary);
    expect(page).not.toContain('button');
    expect(page).toContain('Only your guardian can unblock');
  });
});
