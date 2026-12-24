import { loadConfig, type AppConfig } from "./config.js";
import { fetchCalendar, type CalendarDay, type CalendarEvent } from "./calendar.js";
import { fetchWeather, type WeatherPayload } from "./weather.js";
import { getWasteInfo, type WasteInfo } from "./waste.js";
import { getWateringInfo, type WateringInfo } from "./watering.js";
import {
  buildShoppingPayload,
  type ShoppingPayload,
} from "./list-store.js";
import {
  readStudioLayout,
  resolveStudioLayoutPath,
  shoppingLabelFromLayout,
} from "./studio-layout.js";

export type PollPayload = {
  title: string;
  plugin_label: string;
  updated_at: string;
  weather: WeatherPayload;
  waste: WasteInfo;
  watering: WateringInfo;
  events: CalendarEvent[];
  days: CalendarDay[];
  shopping: ShoppingPayload;
};

export const SERVICE_NAME = "trmnl-plugin";
export const SERVICE_VERSION = "0.3.1";

export type BuildPollOptions = {
  config?: AppConfig;
  now?: Date;
  /** Override Studio layout path (tests). Default: STUDIO_LAYOUT_PATH / data/studio-layout.json. */
  layoutPath?: string;
  /** Override shopping label (tests). Default: shopping block label from layout. */
  shoppingLabel?: string;
  /** Test hooks */
  icsText?: string;
  weatherFetch?: typeof fetch;
  calendarFetch?: typeof fetch;
};

/** Live fridge dashboard JSON for TRMNL Private Plugin Liquid. */
export async function buildPollPayload(
  options: BuildPollOptions = {},
): Promise<PollPayload> {
  const config = options.config ?? loadConfig();
  const now = options.now ?? new Date();

  const [weather, calendar] = await Promise.all([
    fetchWeather({
      lat: config.weatherLat,
      lon: config.weatherLon,
      tz: config.weatherTz,
      cacheMs: config.weatherCacheMs,
      fetchImpl: options.weatherFetch,
    }),
    fetchCalendar({
      icsUrl: config.calendarIcsUrl,
      zone: config.weatherTz,
      days: 7,
      cacheMs: config.calendarCacheMs,
      now,
      icsText: options.icsText,
      fetchImpl: options.calendarFetch,
    }),
  ]);

  const shoppingLabel =
    options.shoppingLabel ??
    shoppingLabelFromLayout(
      await readStudioLayout(
        options.layoutPath ?? resolveStudioLayoutPath(),
      ),
    );

  // List is read from the active backend on every poll (no cache) so MCP/HA edits show next refresh.
  const shopping = await buildShoppingPayload({
    dbPath: config.listDbPath,
    label: shoppingLabel,
  });

  return {
    title: "CreaFridge",
    plugin_label: "CreaFridge",
    updated_at: now.toISOString(),
    weather,
    waste: getWasteInfo(now, config.weatherTz),
    watering: getWateringInfo(now, config.weatherTz),
    events: calendar.events,
    days: calendar.days,
    shopping,
  };
}

export function buildHealthPayload() {
  return {
    status: "ok" as const,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
  };
}
