import { DeveloperError, getFqn, type AnyClass } from '@leyyo/core';
import { Repo, repositories } from '@leyyo/entity';

/** Where the records of one of this package's entities are kept. */
interface OwnedPlace {
  /** The record store, by name; `main` when missing. */
  readonly store?: string | undefined;
  readonly collection: string;
}

/** A repository this package makes for its own entity; its ids are given. */
class OwnedRepo extends Repo {
  constructor(entity: AnyClass, place: OwnedPlace) {
    super(entity, {
      ...(place.store === undefined ? {} : { store: place.store }),
      collection: place.collection,
      ids: 'given',
      leyyoOwned: true,
    });
  }
}

/**
 * The repository of an entity of this package: the one made already (an application may make its
 * own), else a new one in the place.
 * @internal
 */
export function ownedRepo(entity: AnyClass, place: OwnedPlace): Repo {
  return repositories.find(entity) ?? new OwnedRepo(entity, place);
}

/**
 * Makes the repository as its store is attached, so the schema step plans its collection before
 * anything is written.
 * @throws {DeveloperError} `leyyo.flow.entity.second-place` when this package keeps the entity in
 * another store or collection already.
 * @internal
 */
export function prepareOwnedRepo(entity: AnyClass, place: OwnedPlace): void {
  const repo = ownedRepo(entity, place);
  if (!(repo instanceof OwnedRepo)) {
    return;
  }
  const kept = `${repo.storage.store}/${repo.storage.collection}`;
  const asked = `${place.store ?? 'main'}/${place.collection}`;
  if (kept !== asked) {
    const name = getFqn(entity) ?? entity.name;
    throw new DeveloperError(
      'leyyo.flow.entity.second-place',
      `${name} is kept in ${kept} already, not in ${asked}`,
      {
        entity: name,
        kept,
        asked,
        hint: 'An entity has one repository, so a second place would never be written: its records would go to the first one.',
        fix: 'Give every setup of this kind the same store and collection; a test that changes them calls repositories.$testReset() first.',
      },
    );
  }
}
