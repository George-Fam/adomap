import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { shareHistory } from '../../domain/pace/share';

/**
 * `load` with answers shared per request until the returned function is dropped, and the instants a
 * whole-backlog request asks for too answered from it (`shareHistory`). A failure is not kept.
 */
export function sharedHistory(
  load: (request: HistoryRequest) => Promise<HistoryResult | AppError>,
): (request: HistoryRequest) => Promise<HistoryResult | AppError> {
  return shareHistory(load);
}
