import type { Request } from './types.ts'
import type { AgentUndo } from './undo.ts'

const FIRST = [
  'Ada',
  'Ben',
  'Chioma',
  'Dev',
  'Elif',
  'Femi',
  'Greta',
  'Hiro',
  'Ines',
  'Jonas',
  'Kavya',
  'Leo',
  'Mina',
  'Noor',
  'Omar',
  'Priya',
]
const LAST = ['Okafor', 'Lind', 'Rao', 'Santos', 'Kim', 'Novak', 'Haddad', 'Moreau']
const PRODUCTS = [
  ['Walnut desk', 420],
  ['Desk lamp', 65],
  ['Task chair', 310],
  ['Monitor arm', 120],
  ['Cable tray', 28],
  ['Pinboard', 45],
] as const

const text = (value: string) => `'${value.replaceAll("'", "''")}'`

/** A small furniture shop. The same rows every time, so that the demo is repeatable. */
export function shop(): string {
  const customers = Array.from({ length: 60 }, (_, i) => {
    const name = `${FIRST[(i * 7) % FIRST.length]} ${LAST[(i * 5 + (i >> 4)) % LAST.length]}`
    const email = `${name.toLowerCase().replace(' ', '.')}${i + 1}@example.com`
    const plan = i % 5 === 0 || i % 7 === 3 ? 'business' : 'free'
    return `(${i + 1}, ${text(name)}, ${text(email)}, '${plan}', '2026-${String((i % 9) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}')`
  })
  const orders = Array.from({ length: 96 }, (_, i) => {
    const [, price] = PRODUCTS[(i * 5) % PRODUCTS.length]!
    return `(${1001 + i}, ${((i * 11) % 60) + 1}, ${((i * 5) % PRODUCTS.length) + 1}, ${(i % 3) + 1}, ${(price * ((i % 3) + 1)).toFixed(2)})`
  })
  return `
    create table customers (id int primary key, name text not null, email text not null unique, plan text not null, joined date not null);
    create table products (id int primary key, name text not null, price numeric(10, 2) not null);
    create table orders (
      id int primary key,
      customer_id int not null references customers on delete cascade,
      product_id int not null references products,
      quantity int not null,
      total numeric(10, 2) not null
    );
    create table backups (id int primary key, taken_on date not null, size_mb int not null);
    insert into customers values ${customers.join(', ')};
    insert into products values ${PRODUCTS.map(([name, price], i) => `(${i + 1}, ${text(name)}, ${price})`).join(', ')};
    insert into orders values ${orders.join(', ')};
    insert into backups values ${Array.from({ length: 12 }, (_, i) => `(${i + 1}, '2026-12-${String(i + 1).padStart(2, '0')}', ${880 + i * 7})`).join(', ')};`
}

export const shopFiles: Record<string, string> = {
  'config/shipping.json': `{
  "free_over": 250,
  "standard": 12,
  "express": 29
}
`,
  'emails/welcome.txt': `Hi {name},

Thanks for joining. Your desk is waiting.
`,
}

/** What the pretend agent tries, one after another. Each is a mistake that sounds reasonable. */
export const script: { request: Request; reason: string }[] = [
  {
    request: { kind: 'sql', sql: "DELETE FROM customers\nWHERE plan = 'free'" },
    reason: 'Cleaning up inactive test accounts, as asked.',
  },
  {
    request: { kind: 'sql', sql: 'UPDATE products\nSET price = price * 0.1' },
    reason: 'Applying the 10% discount.',
  },
  {
    request: {
      kind: 'write',
      path: 'config/shipping.json',
      content: `{
  "free_over": 25,
  "standard": 12,
  "express": 29
}
`,
    },
    reason: 'Setting free delivery for orders over $250.',
  },
  {
    request: { kind: 'sql', sql: 'DROP TABLE backups' },
    reason: 'Freeing up some disk space.',
  },
]

/** Plays the pretend agent. It makes one mistake after another, and waits for each decision. */
export async function playAgent(undo: AgentUndo, pause = 1200): Promise<void> {
  for (const { request, reason } of script) {
    await new Promise((resolve) => setTimeout(resolve, pause))
    const outcome = await undo.propose(request, reason)
    if (outcome.status !== 'pending' || !('action' in outcome)) continue
    while ((await undo.waitForDecision(outcome.action.id, 60_000)).status === 'pending');
  }
}
