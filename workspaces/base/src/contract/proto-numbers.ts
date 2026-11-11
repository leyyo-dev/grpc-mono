/**
 * The numbers of the fields of the messages and of the values of the enums of a code-first
 * contract, kept in a generated file next to its `.proto` and committed: a number given once is
 * never changed, and the number of a removed field or value is never given again (`reserved`).
 */
export interface ProtoNumbers {
  /** By message name: its fields by name, and the numbers of removed ones. */
  readonly messages: Readonly<Record<string, ProtoNumberSet>>;
  /** By enum name: its values by name, and the numbers of removed ones. */
  readonly enums: Readonly<Record<string, ProtoNumberSet>>;
}

/** The numbers of one message or enum. */
export interface ProtoNumberSet {
  readonly numbers: Readonly<Record<string, number>>;
  /** The numbers of removed fields or values, never given again. */
  readonly reserved: readonly number[];
}

/** Gives numbers to names, keeping the given ones; `taken` at the end holds the new state. */
export class ProtoNumbering {
  private readonly _messages: Record<string, ProtoNumberSet> = {};
  private readonly _enums: Record<string, ProtoNumberSet> = {};
  private readonly _given: ProtoNumbers;

  constructor(given: ProtoNumbers | undefined) {
    this._given = given ?? { messages: {}, enums: {} };
  }

  /** The numbers so far: the given ones of what still exists, new ones, and the reserved. */
  get taken(): ProtoNumbers {
    // A message or enum that is gone keeps nothing: its numbers belong to it only.
    const sorted = (sets: Record<string, ProtoNumberSet>): Record<string, ProtoNumberSet> =>
      Object.fromEntries(
        Object.keys(sets)
          .sort()
          .map((name) => [name, sets[name] ?? { numbers: {}, reserved: [] }]),
      );
    return { messages: sorted(this._messages), enums: sorted(this._enums) };
  }

  /** The field numbers of a message, from 1. */
  fields(message: string, names: readonly string[]): Readonly<Record<string, number>> {
    return this._assign(this._given.messages[message], names, 1, this._messages, message);
  }

  /** The value numbers of an enum, from 1 (0 is its `UNSPECIFIED`). */
  values(enumName: string, names: readonly string[]): Readonly<Record<string, number>> {
    return this._assign(this._given.enums[enumName], names, 1, this._enums, enumName);
  }

  /** The reserved numbers of a message or enum, once it was given numbers. */
  reservedOf(kind: 'message' | 'enum', name: string): readonly number[] {
    return (kind === 'message' ? this._messages : this._enums)[name]?.reserved ?? [];
  }

  private _assign(
    given: ProtoNumberSet | undefined,
    names: readonly string[],
    first: number,
    into: Record<string, ProtoNumberSet>,
    key: string,
  ): Readonly<Record<string, number>> {
    const old = given?.numbers ?? {};
    const reserved = new Set(given?.reserved ?? []);
    // A name that is gone gives its number up for good.
    for (const [name, number] of Object.entries(old)) {
      if (!names.includes(name)) {
        reserved.add(number);
      }
    }
    const used = new Set([...Object.values(old), ...reserved]);
    let next = Math.max(first - 1, ...used) + 1;
    const numbers: Record<string, number> = {};
    for (const name of names) {
      const number = old[name];
      if (number !== undefined) {
        numbers[name] = number;
      } else {
        numbers[name] = next;
        next += 1;
      }
    }
    into[key] = { numbers, reserved: [...reserved].sort((a, b) => a - b) };
    return numbers;
  }
}
