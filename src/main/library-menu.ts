import type { Repository } from './db';
import { normalizeLibraryMenuOrder } from '../shared/library-menu';

const MENU_SETTING = 'libraryMenuOrder';

export function loadLibraryMenuOrder(repo: Pick<Repository, 'getSetting'>) {
  return normalizeLibraryMenuOrder(repo.getSetting(MENU_SETTING));
}

export function saveLibraryMenuOrder(repo: Pick<Repository, 'setSetting'>, value: unknown) {
  const order = normalizeLibraryMenuOrder(value);
  if (!Array.isArray(value) || value.length !== order.length || order.some((key, index) => key !== value[index])) {
    throw new Error('菜单顺序无效');
  }
  repo.setSetting(MENU_SETTING, order);
  return order;
}
