import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseSizeError, type VkAdsClient } from "../client.js";
import { VkAdsError } from "../types.js";
import { compact, csv, fail, ok, READ_ONLY } from "./util.js";

class AudienceContractError extends Error {}
function readFailure(error: unknown) {
  if (error instanceof VkAdsError) {
    const code = (error.body as { error?: { code?: unknown } } | undefined)?.error?.code;
    const known = ["NOT_READY", "NOT_FOUND", "DELETED", "WAIT_TIMEOUT", "ERR_ACCESS_DENIED", "invalid_token", "expired_token"];
    // Do not forward arbitrary provider messages/lines into errors or telemetry.
    const suffix = typeof code === "string" && known.includes(code) ? ` ${code}` : "";
    return fail(`HTTP ${error.status}${suffix}: чтение VK не выполнено; данные неизвестны, фильтр не расширен.`);
  }
  if (error instanceof AudienceContractError || error instanceof ResponseSizeError) return fail(error.message);
  return fail("Не удалось прочитать/проверить ответ VK. Данные неизвестны, а не пусты; проверьте подключение и контракт ответа.");
}

// Local safety limits, not claims about undocumented VK quotas.
const id = () => z.number().int().positive().safe();
const ids = () => z.array(id()).min(1).max(100);
const paging = () => ({
  limit: z.number().int().min(1).max(100).default(50).describe("До 100 строк в ответе; это не итог аккаунта."),
  offset: z.number().int().min(0).max(100000).default(0).describe("Смещение; для phrase lists/phrases/errors/relations применяется локально к ответу VK."),
});
const count = () => z.number().int().nonnegative().safe();
const text = () => z.string().max(10000);
const listRow = z.object({ id: id(), name: text().optional(), status: text().nullable().optional(),
  phrases_cnt: count().nullable().optional(), stop_phrases_cnt: count().nullable().optional(),
  errors_cnt: count().nullable().optional(), created: text().optional(), updated: text().optional(), category: text().optional() });
const phraseRow = z.object({ phrase: text(), stop_phrases: z.array(text()).max(1000).nullable().optional(),
  expires: z.number().finite().nonnegative().nullable().optional(), fading: text().nullable().optional(),
  price_coeff: z.number().finite().nullable().optional(), sub: text().optional() });
const errorRow = z.object({ line_number: count().optional(), source_line: text().optional(),
  message: text().optional(), code: z.union([z.number(), text()]).optional() });
const segmentRow = z.object({ id: id(), name: text().optional(), pass_condition: z.number().int().optional(),
  relations_count: count().nullable().optional(), created: text().optional(), updated: text().optional() });
const relationRow = z.object({ id: id(), object_type: text(), object_id: z.number().int().safe(),
  params: z.record(z.unknown()).optional() });
const groupRow = z.object({ id: id(), ad_plan_id: id().optional(), name: text().optional(), status: text().optional(),
  targetings: z.record(z.unknown()).nullable().optional() });

function parsePage<T extends z.ZodTypeAny>(body: unknown, row: T) {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const record = body as { items?: unknown; count?: unknown };
    // An empty phrase-list read is `{items: null}`, not `{items: []}`. A positive
    // count with a null page is still unknown, not an empty account.
    if (record.items === null && (record.count === undefined || record.count === 0)) {
      body = { ...record, items: [] };
    }
  }
  return z.object({ items: z.array(row), count: count().optional(), errors_cnt: count().nullable().optional() }).parse(body);
}
function localPage<T>(page: { items: T[]; count?: number; errors_cnt?: number | null }, limit: number, offset: number) {
  const selected = page.items.slice(offset, offset + limit);
  return { items: selected, ...compact({ errors_cnt: page.errors_cnt }), _page: {
    mode: "local_response_slice", offset, limit, returned: selected.length,
    response_items_count: page.items.length, upstream_count: page.count ?? null,
    next_offset: offset + selected.length < page.items.length ? offset + selected.length : null,
    upstream_completeness: "unverified",
  } };
}
function serverPage(page: { items: unknown[]; count?: number }, limit: number, offset: number) {
  if (page.items.length > limit) throw new AudienceContractError("VK не соблюдает limit; полнота/пагинация не подтверждены.");
  const more = page.count === undefined ? page.items.length === limit : offset + page.items.length < page.count;
  return { mode: "upstream_page", offset, limit, scanned: page.items.length, upstream_count: page.count ?? null,
    next_offset: more && page.items.length ? offset + page.items.length : null,
    incomplete: page.items.length < limit && more, upstream_completeness: "unverified" };
}
function verifyIds(items: { id: number }[], selected?: number[]) {
  if (new Set(items.map(row => row.id)).size !== items.length || (selected && items.some(row => !selected.includes(row.id)))) {
    throw new AudienceContractError("VK вернул повторяющиеся ID или объекты вне запрошенных ID; фильтр не расширяется.");
  }
}
function output(body: unknown) {
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > 100000) return fail("Ответ инструмента слишком велик; уменьшите limit. Частичные строки не возвращаются.");
  return ok(body);
}
const CONTEXT = "VK использует предыдущие поиски пользователя: это настройка аудитории, не поисковый запрос в момент показа. Метрик эффективности отдельных фраз этот инструмент не предоставляет. ";

export function registerAudienceTools(server: McpServer, client: VkAdsClient): void {
  server.registerTool("list_search_phrase_lists", {
    title: "Списки поисковых фраз", annotations: READ_ONLY,
    description: CONTEXT + "Метаданные списков: status, количество фраз/минус-фраз и ошибок. Неизвестные статусы и отсутствующие значения не считаются ready/нулём. phraseListIds — ID списков, не сегментов или групп. limit/offset — локальный срез одного ответа; серверная пагинация не подтверждена.",
    inputSchema: z.object({ phraseListIds: ids().optional(), ...paging() }).strict(),
  }, async ({ phraseListIds, limit, offset }) => {
    try {
      const page = parsePage(await client.getBounded("v3/search_phrases.json", compact({ ids: csv(phraseListIds) })), listRow);
      verifyIds(page.items, phraseListIds);
      return output({ ...localPage(page, limit, offset), _context: { id_type: "phrase_list",
        requested_ids_not_in_response: phraseListIds?.filter(id => !page.items.some(row => row.id === id)) ?? [],
        readiness_source: "status_from_api_only" } });
    } catch (e) { return readFailure(e); }
  });

  server.registerTool("get_search_phrase_list", {
    title: "Фразы и минус-фразы списка", annotations: READ_ONLY,
    description: CONTEXT + "Читает phrase, stop_phrases, expires (сырой lookback; единицы требуют сверки), fading и price_coeff как вернул VK. Отсутствующие поля неизвестны. Статус готовности смотрите в list_search_phrase_lists; ошибки импорта — get_search_phrase_errors. limit/offset — локальный срез, не параметры API. Большой ответ отклоняется без усечения строк.",
    inputSchema: z.object({ phraseListId: id(), ...paging() }).strict(),
  }, async ({ phraseListId, limit, offset }) => {
    try {
      const page = parsePage(await client.getBounded(`v3/search_phrases/${phraseListId}.json`), phraseRow);
      return output({ ...localPage(page, limit, offset), _context: { phrase_list_id: phraseListId,
        expires_unit: "unverified", readiness: "not_inferred", performance: "not_available" } });
    } catch (e) { return readFailure(e); }
  });

  server.registerTool("get_search_phrase_errors", {
    title: "Ошибки списка поисковых фраз", annotations: READ_ONLY,
    description: "Читает ошибки импорта настроенного списка (errors=1): line_number, source_line, message, code. Это строки рекламодателя, не история поисков людей. Не сохраняйте их в логах. Ошибки доступа/NOT_READY не превращаются в пустой список. limit/offset — локальный срез одного ответа.",
    inputSchema: z.object({ phraseListId: id(), ...paging() }).strict(),
  }, async ({ phraseListId, limit, offset }) => {
    try {
      const page = parsePage(await client.getBounded(`v3/search_phrases/${phraseListId}.json`, { errors: 1 }), errorRow);
      return output({ ...localPage(page, limit, offset), _context: { phrase_list_id: phraseListId } });
    } catch (e) { return readFailure(e); }
  });

  server.registerTool("list_audience_segments", {
    title: "Сегменты аудитории", annotations: READ_ONLY,
    description: "Читает одну страницу сегментов VK (до 100). segmentIds — ID сегментов, не phraseListIds или adGroupIds. Для источников сегмента используйте get_audience_segment_relations; для групп — list_audience_ad_groups. count относится к выборке API, а не числу клиентов или конверсий.",
    inputSchema: z.object({ segmentIds: ids().optional(), ...paging() }).strict(),
  }, async ({ segmentIds, limit, offset }) => {
    try {
      const page = parsePage(await client.getBounded("v2/remarketing/segments.json", compact({ _id__in: csv(segmentIds), limit, offset,
        fields: "id,name,pass_condition,relations_count,created,updated" })), segmentRow);
      verifyIds(page.items, segmentIds);
      return output({ items: page.items, _page: serverPage(page, limit, offset), _context: { id_type: "audience_segment" } });
    } catch (e) { return readFailure(e); }
  });

  server.registerTool("get_audience_segment_relations", {
    title: "Источники сегмента аудитории", annotations: READ_ONLY,
    description: "Читает связи одного сегмента: id — ID связи, object_id имеет смысл только вместе с object_type. remarketing_search_phrases означает список фраз; segment — вложенный сегмент. params сохраняются без переинтерпретации. Нет автоматического обхода вложенных сегментов. limit/offset — локальный срез одного ответа.",
    inputSchema: z.object({ segmentId: id(), ...paging() }).strict(),
  }, async ({ segmentId, limit, offset }) => {
    try {
      const page = parsePage(await client.getBounded(`v2/remarketing/segments/${segmentId}/relations.json`, {
        fields: "id,object_id,object_type,params",
      }), relationRow);
      verifyIds(page.items);
      return output({ ...localPage(page, limit, offset), _context: { segment_id: segmentId, nested_segments: "not_expanded" } });
    } catch (e) { return readFailure(e); }
  });

  server.registerTool("list_audience_ad_groups", {
    title: "Группы с сегментами аудитории", annotations: READ_ONLY,
    description: "Проверяет targetings.segments у одной страницы групп и возвращает прямые ссылки на segmentIds. Не использует неподтверждённый серверный фильтр сегментов или legacy campaign_ids. limit/offset относятся к СКАНИРУЕМЫМ группам; пустой результат не доказывает отсутствие связей в аккаунте. Продолжайте по _page.next_offset. Неполные targetings отмечаются как неизвестные; отрицательные ID не приравниваются к положительным, вложенные сегменты не раскрываются. Остальной таргетинг возвращается без изменений.",
    inputSchema: z.object({ segmentIds: ids(), adGroupIds: ids().optional(), ...paging() }).strict(),
  }, async ({ segmentIds, adGroupIds, limit, offset }) => {
    try {
      const page = parsePage(await client.getBounded("v2/ad_groups.json", compact({ _id__in: csv(adGroupIds), limit, offset,
        fields: "id,name,status,ad_plan_id,targetings" })), groupRow);
      verifyIds(page.items, adGroupIds);
      const unknownGroupIds: number[] = [];
      const items = page.items.filter(group => {
        const segments = group.targetings?.segments;
        if (!Array.isArray(segments) || !segments.every(value => Number.isSafeInteger(value))) {
          unknownGroupIds.push(group.id);
          return false;
        }
        return segments.some(value => segmentIds.includes(value));
      });
      return output({ items, _page: serverPage(page, limit, offset), _context: {
        segment_ids: segmentIds, matching_groups_on_page: items.length, unknown_group_ids: unknownGroupIds,
        scope: "direct_references_on_scanned_page", nested_segments: "not_expanded", account_completeness_verified: false,
      } });
    } catch (e) { return readFailure(e); }
  });
}
