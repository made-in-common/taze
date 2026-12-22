import type { Queue } from '@henrygd/queue'
import type { NpmConfig } from 'get-npm-meta'
import type { DiffType, PackageData } from '../types'
import { AsyncLocalStorage } from 'node:async_hooks'

export interface ResolveRunCache {
  filteredVersions: WeakMap<PackageData, Map<string, string[]>>
  maxSatisfying: WeakMap<PackageData, Map<string, string | undefined>>
  npmConfigByCwd: Map<string, Promise<NpmConfig>>
  minForRange: Map<string, string | null>
  semverDiff: Map<string, DiffType>
}

export function createResolveRunCache(): ResolveRunCache {
  return {
    filteredVersions: new WeakMap(),
    maxSatisfying: new WeakMap(),
    npmConfigByCwd: new Map(),
    minForRange: new Map(),
    semverDiff: new Map(),
  }
}

export const queueContext = new AsyncLocalStorage<Queue>()
export const resolveCacheContext = new AsyncLocalStorage<ResolveRunCache>()
