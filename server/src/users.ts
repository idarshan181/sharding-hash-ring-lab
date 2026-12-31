import type { User } from "./store.ts";

const FIRST = ["Asha", "Bruno", "Chidi", "Dagny", "Emeka", "Farah", "Goran", "Hina", "Ivo", "Juno"];
const LAST = ["Lindqvist", "Okafor", "Moreau", "Tanaka", "Haddad", "Novak", "Ferreira", "Walsh", "Iyer", "Castillo"];
const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

// `random` returns [0, 1) like Math.random; tests inject a seeded one.
export function makeUser(id: number, random: () => number, createdAt: string): User {
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
  let suffix = "";
  for (let i = 0; i < 6; i++) suffix += pick([...ALNUM]);
  return { id, name: `${pick(FIRST)} ${pick(LAST)}`, email: `user${id}_${suffix}@shard.demo`, created_at: createdAt };
}
