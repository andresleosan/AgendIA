"use client";

import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/client/api';
import { ownerApiFetch, type OwnerRequestScope } from '@/lib/client/owner-request-scope';
import { isSubscriptionAllowed } from '@/lib/sarin/subscription';
import {
  serviceArchiveCommandSchema, serviceArchiveResultSchema, serviceCatalogSchema,
  type ServiceArchiveCommand, type ServiceCatalog,
} from '@/lib/service-archive';
import type { Business } from '@/types/firestore';

type Action = ServiceArchiveCommand['action'];
type Service = ServiceCatalog['services'][number];
type Change = { command: ServiceArchiveCommand; body: string; service: Service };
type View =
  | { phase: 'loading' | 'denied' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; catalog: ServiceCatalog; message: string }
  | { phase: 'review' | 'writing' | 'unknown'; catalog: ServiceCatalog; change: Change };

const conflict = 'El catálogo cambió. Actualízalo y revisa los servicios y sus recursos antes de continuar.';
const last = 'Conserva al menos un servicio con una persona o estación activa.';
function reason(business: Business, catalog: ServiceCatalog, action: Action, service: Service) {
  if (!isSubscriptionAllowed(business)) return 'Necesitas una suscripción vigente para cambiar el catálogo.';
  const active = (item: Service) => business.resources.some(resource => resource.active && item.resourceIds.includes(resource.id));
  if (action === 'archive' && !catalog.services.some(item => item.id !== service.id && active(item))) return last;
  if (action === 'restore' && (!active(service) || !service.resourceIds.every(id => business.resources.some(resource => id === resource.id)))) {
    return 'Verifica las personas o estaciones asignadas en Mi negocio antes de restaurar.';
  }
  if ((action === 'archive' ? catalog.archivedServices : catalog.services).length >= 60) return 'Ya hay 60 servicios en la lista de destino.';
  return '';
}

function checkResult(value: unknown, businessId: string, command: ServiceArchiveCommand) {
  const { catalog, replayed } = serviceArchiveResultSchema.parse(value);
  if (catalog.businessId !== businessId || catalog.revision <= command.expectedRevision) throw new Error();
  // The server returns the latest catalog on replay, even if a later operation reversed this one.
  if (catalog.revision > command.expectedRevision + 1) {
    if (!replayed) throw new Error();
    return { catalog, message: 'El cambio ya se había guardado. El catálogo incluye cambios posteriores.' };
  }
  const archived = command.action === 'archive';
  const destination = archived ? catalog.archivedServices : catalog.services;
  if (!destination.some(item => item.id === command.serviceId)) throw new Error();
  return { catalog, message: archived ? 'Servicio archivado.' : 'Servicio restaurado.' };
}

export function useServiceArchive(business: Business, scope: OwnerRequestScope) {
  const path = '/api/businesses/' + encodeURIComponent(scope.businessId) + '/catalog';
  const [view, render] = useState<View>({ phase: 'loading' });
  const state = useRef(view);
  const live = useRef(true);
  const latest = useRef(business); latest.current = business;
  const minimum = useRef(0);
  minimum.current = Math.max(minimum.current, business.catalogRevision ?? 0);
  const request = useRef<AbortController | null>(null);
  const current = () => live.current && scope.isCurrent() && scope.canRead();
  const allowed = () => current() && state.current === view && !request.current;
  function publish(next: View) {
    if (!live.current || !scope.isCurrent()) return;
    state.current = next; render(next);
  }
  function failed(message: string) { publish({ phase: 'error', message }); }
  async function run(change?: Change) {
    if (!current() || request.current || (change && !scope.canStartAction())) return;
    const source = state.current;
    if (change) {
      if (!('change' in source) || source.change !== change) return;
      publish({ ...source, phase: 'writing' });
    } else publish({ phase: 'loading' });
    const controller = request.current = new AbortController();
    const owns = () => live.current && scope.isCurrent() && request.current === controller && !controller.signal.aborted;
    const unknown = () => {
      if ('change' in source && change) publish({ ...source, phase: 'unknown' });
      else failed('No pudimos comprobar el catálogo. Vuelve a consultarlo.');
    };
    const timer = setTimeout(() => {
      if (!owns()) return;
      request.current = null; controller.abort(); unknown();
    }, change ? 20000 : 10000);
    try {
      const response = await ownerApiFetch<unknown>(scope, change ? 'write' : 'read', path,
        { signal: controller.signal, ...(change ? { method: 'PATCH', body: change.body } : {}) }, owns);
      if (!owns() || !scope.canRead()) return;
      const result = change ? checkResult(response, scope.businessId, change.command)
        : { catalog: serviceCatalogSchema.parse(response), message: '' };
      if (result.catalog.businessId !== scope.businessId) throw new Error();
      if (result.catalog.revision < minimum.current) { failed(conflict); return; }
      minimum.current = result.catalog.revision;
      publish({ phase: 'ready', ...result });
    } catch (cause) {
      if (!owns()) return;
      if (cause instanceof ApiError) {
        if ([401, 403, 404, 428].includes(cause.status)) { publish({ phase: 'denied' }); return; }
        if (cause.status === 409) { failed(cause.code === 'CATALOG_LAST_SERVICE' ? last :
          cause.code === 'CATALOG_REQUEST_CONFLICT' ? 'Esta solicitud se usó para otro cambio. Comprueba el catálogo.' : conflict); return; }
        if (cause.status === 402) { failed('Revisa tu suscripción antes de hacer cambios en los servicios.'); return; }
        if (cause.status === 400) { failed('No pudimos validar la solicitud. Vuelve a cargar el catálogo.'); return; }
      }
      unknown();
    } finally {
      clearTimeout(timer);
      if (request.current === controller) request.current = null;
    }
  }
  useEffect(() => {
    live.current = true;
    void run();
    return () => { live.current = false; request.current?.abort(); request.current = null; };
  }, [scope]);
  const stale = (view.phase === 'ready' || view.phase === 'review') && view.catalog.revision < minimum.current;
  function review(action: Action, id: string) {
    if (!allowed() || view.phase !== 'ready' || !scope.canStartAction() || view.catalog.revision < minimum.current) return;
    const service = (action === 'archive' ? view.catalog.services : view.catalog.archivedServices).find(item => item.id === id);
    if (!service || reason(latest.current, view.catalog, action, service)) return;
    const command = serviceArchiveCommandSchema.parse({ action, serviceId: id, requestId: crypto.randomUUID(), expectedRevision: view.catalog.revision });
    publish({ phase: 'review', catalog: view.catalog, change: { command, service, body: JSON.stringify(command) } });
  }
  function confirm() {
    if (!allowed() || (view.phase !== 'review' && view.phase !== 'unknown')) return;
    if (view.phase === 'review' && (view.catalog.revision < minimum.current ||
      reason(latest.current, view.catalog, view.change.command.action, view.change.service))) { failed(conflict); return; }
    void run(view.change);
  }
  return {
    view: stale ? { phase: 'error' as const, message: conflict } : view,
    reason: (action: Action, service: Service) => view.phase === 'ready' ? reason(business, view.catalog, action, service) : '',
    review, confirm,
    back: () => { if (allowed() && view.phase === 'review') publish({ phase: 'ready', catalog: view.catalog, message: '' }); },
    refresh: () => { if (allowed() && (view.phase === 'error' || view.phase === 'ready' || stale)) void run(); },
  };
}
