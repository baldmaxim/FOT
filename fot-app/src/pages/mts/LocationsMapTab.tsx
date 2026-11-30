import { type FC, type RefObject, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, TileLayer, Marker, Polyline, Polygon, Popup, CircleMarker, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  useMtsLastLocations,
  useMtsMappings,
  useMtsSubscribers,
  useMtsRecentTracks,
  useMtsConnectionSettings,
  useMtsGeofences,
  useMtsSkudPasses,
} from '../../hooks/useMtsData';
import type { IMtsSkudPass } from '../../services/mtsService';
import { groupMtsLocations, locationGroupKey } from '../../utils/groupMtsLocations';
import {
  applySkudPasses,
  countZoneStatuses,
  isZoneCheckUnavailable,
  skudObjectLabel,
  skudPassTimeLabel,
} from '../../utils/mtsZoneCheck';
import { MtsLocationGroupMarker, type IMtsSubscriberLabel } from './MtsLocationGroupMarker';
import { MtsMapEmployeeSearch, type IMapSearchOption } from './MtsMapEmployeeSearch';
import pageStyles from './MtsPage.module.css';
import mapStyles from './LocationsMap.module.css';

const TILE_URL = (import.meta.env.VITE_MAP_TILE_URL as string | undefined)
  || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const DEFAULT_CENTER: [number, number] = [55.7558, 37.6173];

// Цвета для треков (циклически).
const TRACK_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#a855f7', '#f59e0b', '#0891b2'];

// Простые HTML-маркеры треков (без зависимости от внешних иконок).
const labelIcon = (text: string, color: string): L.DivIcon =>
  L.divIcon({
    className: '',
    html: `<div style="display:flex;align-items:center;gap:4px;"><div style="width:14px;height:14px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,0.4);"></div><span style="background:#fff;padding:2px 6px;border-radius:4px;border:1px solid #d1d5db;font-size:11px;font-weight:600;white-space:nowrap;">${text}</span></div>`,
    iconSize: [80, 18],
    iconAnchor: [7, 9],
  });

interface IFitProps {
  points: Array<{ lat: number; lng: number }>;
  /**
   * Масштаб подгоняется один раз на ключ (режим, сотрудник и дни треков): обновление точек раз в 5 минут
   * и поиск сотрудника масштаб не сбрасывают.
   */
  fitKey: string;
}

const FitBounds: FC<IFitProps> = ({ points, fitKey }) => {
  const map = useMap();
  const fittedKey = useRef<string | null>(null);
  useEffect(() => {
    if (fittedKey.current === fitKey || points.length === 0) return;
    const bounds = L.latLngBounds(points.map(p => [p.lat, p.lng]) as L.LatLngTuple[]);
    if (!bounds.isValid()) return;
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
    fittedKey.current = fitKey;
  }, [map, points, fitKey]);
  return null;
};

interface IFocusRequest {
  key: string;
  subscriberId: number;
  /** Повторный выбор того же сотрудника — новый запрос. */
  seq: number;
}

/** Перейти к кружку найденного сотрудника и открыть его подсказку. */
const FocusGroup: FC<{ request: IFocusRequest | null; markers: RefObject<Map<string, L.Marker>> }> = ({
  request, markers,
}) => {
  const map = useMap();
  useEffect(() => {
    if (!request) return undefined;
    const marker = markers.current.get(request.key);
    if (!marker) return undefined;
    const target = marker.getLatLng();
    const zoom = Math.max(map.getZoom(), 15);
    const open = () => marker.openPopup();
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion || (map.getCenter().distanceTo(target) < 1 && map.getZoom() === zoom)) {
      map.setView(target, zoom, { animate: false });
      open();
      return undefined;
    }
    map.once('moveend', open);
    map.flyTo(target, zoom, { duration: 0.4 });
    return () => {
      map.off('moveend', open);
    };
  }, [map, request, markers]);
  return null;
};

export const LocationsMapTab: FC = () => {
  const connQuery = useMtsConnectionSettings();
  const configured = Boolean(connQuery.data?.hasToken);

  // Режимы: 'last' — последние позиции всех; 'tracks' — треки выбранного сотрудника.
  const [mode, setMode] = useState<'last' | 'tracks'>('last');
  const [days, setDays] = useState(1);
  const [selectedSubscriberId, setSelectedSubscriberId] = useState<number | null>(null);

  const lastQuery = useMtsLastLocations(configured && mode === 'last');
  const subsQuery = useMtsSubscribers(configured);
  const mapQuery = useMtsMappings(configured);
  const tracksQuery = useMtsRecentTracks(days, configured && mode === 'tracks');
  const geofencesQuery = useMtsGeofences(configured && mode === 'last');
  const passesQuery = useMtsSkudPasses(configured && mode === 'last');
  const [focusRequest, setFocusRequest] = useState<IFocusRequest | null>(null);
  const markersRef = useRef(new Map<string, L.Marker>());

  const mapBySub = useMemo(() => {
    const m = new Map<number, NonNullable<typeof mapQuery.data>[number]>();
    for (const r of mapQuery.data ?? []) m.set(r.subscriberId, r);
    return m;
  }, [mapQuery.data]);

  const subById = useMemo(() => {
    const m = new Map<number, NonNullable<typeof subsQuery.data>[number]>();
    for (const s of subsQuery.data ?? []) m.set(s.subscriberID, s);
    return m;
  }, [subsQuery.data]);

  /** Точки для FitBounds в режиме «последние». */
  const lastPoints = useMemo(() => {
    return (lastQuery.data ?? [])
      .filter(l => l.latitude != null && l.longitude != null)
      .map(l => ({ lat: l.latitude as number, lng: l.longitude as number }));
  }, [lastQuery.data]);

  const passBySub = useMemo(() => {
    const m = new Map<number, IMtsSkudPass>();
    for (const p of passesQuery.data ?? []) m.set(p.subscriberId, p);
    return m;
  }, [passesQuery.data]);
  /** Цвет гаснет, если проход СКУД новее входа, по которому считал сервер (запросы обновляются порознь). */
  const locations = useMemo(() => applySkudPasses(lastQuery.data, passBySub), [lastQuery.data, passBySub]);

  /** Точки по месту: по одной вышке координаты совпадают — кружок с числом. */
  const groups = useMemo(() => groupMtsLocations(locations ?? []), [locations]);
  const zoneCheckUnavailable = isZoneCheckUnavailable(lastQuery.data);
  const zoneCounts = useMemo(() => countZoneStatuses(locations), [locations]);
  const activeZones = useMemo(
    () => (geofencesQuery.data ?? []).filter(g => g.isActive && g.geometry.length >= 3),
    [geofencesQuery.data],
  );

  const labelFor = useCallback((subscriberId: number): IMtsSubscriberLabel => {
    const mapping = mapBySub.get(subscriberId);
    const sub = subById.get(subscriberId);
    const pass = passBySub.get(subscriberId);
    return {
      name: mapping?.employeeFullName || sub?.name || `#${subscriberId}`,
      phone: mapping?.phone || sub?.phone || null,
      skud: pass ? `${skudObjectLabel(pass)} · ${skudPassTimeLabel(pass)}` : null,
    };
  }, [mapBySub, subById, passBySub]);

  const searchOptions = useMemo<IMapSearchOption[]>(() => (lastQuery.data ?? [])
    .filter(l => l.latitude != null && l.longitude != null)
    .map(l => ({ subscriberId: l.subscriberID, label: labelFor(l.subscriberID).name, phone: labelFor(l.subscriberID).phone }))
    .sort((a, b) => a.label.localeCompare(b.label, 'ru')), [lastQuery.data, labelFor]);

  const registerMarker = useCallback((key: string, marker: L.Marker | null) => {
    if (marker) markersRef.current.set(key, marker);
    else markersRef.current.delete(key);
  }, []);

  const focusSubscriber = (subscriberId: number) => {
    const location = (lastQuery.data ?? []).find(l => l.subscriberID === subscriberId);
    if (location?.latitude == null || location.longitude == null) return;
    const key = locationGroupKey(location.latitude, location.longitude);
    setFocusRequest(prev => ({ key, subscriberId, seq: (prev?.seq ?? 0) + 1 }));
  };

  const checkedAt = lastQuery.dataUpdatedAt
    // По МСК, как и время точек МТС: браузер может быть в другом поясе.
    ? new Date(lastQuery.dataUpdatedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })
    : null;

  /** Треки выбранного сотрудника (или все, если фильтр не задан). */
  const filteredTracks = useMemo(() => {
    const all = tracksQuery.data ?? [];
    if (selectedSubscriberId === null) return all;
    return all.filter(t => t.subscriberID === selectedSubscriberId);
  }, [tracksQuery.data, selectedSubscriberId]);

  /** Точки для FitBounds в режиме «треки». */
  const trackPoints = useMemo(() => {
    const pts: Array<{ lat: number; lng: number }> = [];
    for (const t of filteredTracks) {
      if (t.startLat != null && t.startLon != null) pts.push({ lat: t.startLat, lng: t.startLon });
      if (t.finishLat != null && t.finishLon != null) pts.push({ lat: t.finishLat, lng: t.finishLon });
    }
    return pts;
  }, [filteredTracks]);

  // Список сотрудников с привязкой для дропдауна выбора.
  const linkedOptions = useMemo(() => {
    const list: Array<{ subscriberId: number; label: string }> = [];
    for (const m of mapQuery.data ?? []) {
      if (m.employeeId == null) continue;
      list.push({
        subscriberId: m.subscriberId,
        label: m.employeeFullName || m.displayName || `Абонент #${m.subscriberId}`,
      });
    }
    return list.sort((a, b) => a.label.localeCompare(b.label));
  }, [mapQuery.data]);

  return (
    <section className={pageStyles.card}>
      <div className={pageStyles.toolbarRow}>
        <div className={pageStyles.actions}>
          <button
            className={mode === 'last' ? pageStyles.btn : pageStyles.btnSecondary}
            onClick={() => setMode('last')}
          >
            Последние позиции всех
          </button>
          <button
            className={mode === 'tracks' ? pageStyles.btn : pageStyles.btnSecondary}
            onClick={() => setMode('tracks')}
          >
            Треки сотрудника
          </button>
        </div>
        {mode === 'last' && <MtsMapEmployeeSearch options={searchOptions} onSelect={focusSubscriber} />}
        {mode === 'tracks' && (
          <div className={pageStyles.actions}>
            <select
              className={pageStyles.daysSelect}
              value={selectedSubscriberId ?? ''}
              onChange={e => setSelectedSubscriberId(e.target.value ? Number(e.target.value) : null)}
            >
              <option value="">Все привязанные</option>
              {linkedOptions.map(o => (
                <option key={o.subscriberId} value={o.subscriberId}>{o.label}</option>
              ))}
            </select>
            <select
              className={pageStyles.daysSelect}
              value={days}
              onChange={e => setDays(Number(e.target.value))}
            >
              <option value={1}>1 день</option>
              <option value={3}>3 дня</option>
              <option value={7}>7 дней</option>
            </select>
          </div>
        )}
      </div>

      <p className={pageStyles.hint}>
        {mode === 'last'
          ? 'Точки на карте — последние известные позиции абонентов из последнего опроса MTS.'
          : 'Каждый трек = пара «Старт → Финиш». Цвета — для разных треков. Полилинии прямые (детальный GPS-маршрут не передаётся в этом эндпоинте).'}
      </p>

      {(lastQuery.isLoading || tracksQuery.isLoading) && <p className={pageStyles.hint}>Загрузка…</p>}
      {mode === 'last' && lastQuery.isError && <p className={pageStyles.err}>Не удалось загрузить позиции</p>}
      {mode === 'tracks' && tracksQuery.isError && <p className={pageStyles.err}>Не удалось загрузить треки</p>}

      {mode === 'last' && lastQuery.data && (
        <div className={mapStyles.summary}>
          {zoneCheckUnavailable ? (
            <span className={mapStyles.summaryMuted}>Проверка «дальше 1 км» недоступна</span>
          ) : (
            <>
              <span className={mapStyles.summaryFar}>Дальше 1 км: {zoneCounts.far}</span>
              <span className={mapStyles.summaryUnsure}>неточно: {zoneCounts.unsure}</span>
            </>
          )}
          {checkedAt && <span>проверено {checkedAt}</span>}
        </div>
      )}

      <div className={mapStyles.mapBox}>
        <MapContainer center={DEFAULT_CENTER} zoom={10} scrollWheelZoom attributionControl={false}>
          <TileLayer url={TILE_URL} maxZoom={19} />
          <FitBounds
            points={mode === 'last' ? lastPoints : trackPoints}
            fitKey={mode === 'last' ? 'last' : `tracks:${selectedSubscriberId ?? 'all'}:${days}`}
          />
          <FocusGroup request={mode === 'last' ? focusRequest : null} markers={markersRef} />

          {mode === 'last' && activeZones.map(zone => (
            <Polygon
              key={zone.id}
              positions={zone.geometry.map(p => [p.lat, p.lng] as L.LatLngTuple)}
              pathOptions={{ className: mapStyles.zoneOutline, fill: false, weight: 2, interactive: false }}
            />
          ))}

          {mode === 'last' && groups.map(group => (
            <MtsLocationGroupMarker
              key={group.key}
              group={group}
              labelFor={labelFor}
              zoneCheckUnavailable={zoneCheckUnavailable}
              registerMarker={registerMarker}
              focusedSubscriberId={focusRequest?.subscriberId ?? null}
            />
          ))}

          {mode === 'tracks' && filteredTracks.map((t, idx) => {
            if (t.startLat == null || t.startLon == null || t.finishLat == null || t.finishLon == null) return null;
            const color = TRACK_COLORS[idx % TRACK_COLORS.length];
            const start: L.LatLngTuple = [t.startLat, t.startLon];
            const finish: L.LatLngTuple = [t.finishLat, t.finishLon];
            return (
              <Fragment key={t.trackID}>
                <Polyline
                  positions={[start, finish]}
                  pathOptions={{ color, weight: 3, opacity: 0.85, dashArray: '6,6' }}
                />
                <Marker position={start} icon={labelIcon('Старт', color)}>
                  <Popup>
                    <div style={{ fontSize: 13 }}>
                      <b>Старт</b>
                      <div>{t.startDate ? new Date(t.startDate).toLocaleString('ru-RU') : '—'}</div>
                      {t.startAddress && <div style={{ marginTop: 4 }}>{t.startAddress}</div>}
                    </div>
                  </Popup>
                </Marker>
                <Marker position={finish} icon={labelIcon('Финиш', color)}>
                  <Popup>
                    <div style={{ fontSize: 13 }}>
                      <b>Финиш</b>
                      <div>{t.finishDate ? new Date(t.finishDate).toLocaleString('ru-RU') : '—'}</div>
                      {t.finishAddress && <div style={{ marginTop: 4 }}>{t.finishAddress}</div>}
                    </div>
                  </Popup>
                </Marker>
                <CircleMarker center={start} radius={4} pathOptions={{ color, fillOpacity: 1 }} />
                <CircleMarker center={finish} radius={4} pathOptions={{ color, fillOpacity: 1 }} />
              </Fragment>
            );
          })}
        </MapContainer>
      </div>

      {mode === 'last' && (
        <p className={pageStyles.hint} style={{ marginTop: 8 }}>
          Показано точек: {lastPoints.length} из {lastQuery.data?.length ?? 0} абонентов. Позиции обновляются раз в час фоновым поллером (бесплатно).
        </p>
      )}
      {mode === 'tracks' && (
        <p className={pageStyles.hint} style={{ marginTop: 8 }}>
          Треков: {filteredTracks.length}{selectedSubscriberId !== null ? ` (фильтр по сотруднику)` : ''}.
        </p>
      )}
    </section>
  );
};
