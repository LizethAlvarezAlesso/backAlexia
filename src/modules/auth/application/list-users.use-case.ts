import type { UserDirectory, UserListItem, UserListQuery } from './ports/auth-ports.ts';

export const USER_LIST_MAX_PAGE_SIZE = 100;

export type ListUsers = (
  query: UserListQuery,
) => Promise<{ readonly items: readonly UserListItem[]; readonly total: number }>;

export function createListUsers(deps: { readonly directory: UserDirectory }): ListUsers {
  return (query) =>
    deps.directory.list({
      page: Math.max(0, query.page),
      pageSize: Math.min(Math.max(1, query.pageSize), USER_LIST_MAX_PAGE_SIZE),
      search: query.search?.trim() === '' ? null : (query.search?.trim() ?? null),
      status: query.status,
      sort: query.sort,
    });
}
