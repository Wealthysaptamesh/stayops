import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import * as c from '@stayops/contracts';
import type { Response } from 'express';
import { can, formatMoney, type Role } from '@stayops/domain';
import * as s from '@stayops/services';
import { CONFIG, IdPipe, Perm, type ApiConfig, type AuthedRequest } from './access';

const requireDate = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !c.isLocalDate(value)) throw new BadRequestException(`${name} must be a date in YYYY-MM-DD format`);
  return value;
};

@Controller('v1/properties/:propertyId')
export class PropertyController {
  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {}

  // Read models

  @Get('today')
  @Perm('reservation.read')
  today(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.getToday(req.ctx, propertyId);
  }

  @Get('catalog')
  @Perm('property.read')
  catalog(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.getCatalog(req.ctx, propertyId);
  }

  @Get('calendar')
  @Perm('inventory.read')
  calendar(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    return s.getCalendar(req.ctx, { propertyId, from: requireDate(from, 'from'), to: requireDate(to, 'to') });
  }

  @Get('product-availability')
  @Perm('inventory.read')
  productAvailability(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    return s.getProductAvailability(req.ctx, propertyId, requireDate(from, 'from'), requireDate(to, 'to'));
  }

  @Get('tax-settings')
  @Perm('property.read')
  taxSettings(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.getTaxSettings(req.ctx, propertyId);
  }

  @Post('tax-settings')
  @Perm('tax.manage')
  setTaxSettings(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = c.taxSettingsSchema.parse(body);
    return s.setTaxSettings(req.ctx, { propertyId, gstStatus: input.gstStatus, gstin: input.gstin ?? null, ...(input.roomSlabs ? { roomSlabs: input.roomSlabs.map((x) => ({ fromMinor: x.fromMinor, belowMinor: x.belowMinor, rateBp: x.rateBp, ...(x.note ? { note: x.note } : {}) })) } : {}) });
  }

  @Post('maintenance')
  @Perm('inventory.block')
  maintenance(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.createMaintenanceBlock(req.ctx, { propertyId, ...c.maintenanceSchema.parse(body) });
  }

  @Post('maintenance/:id/release')
  @Perm('inventory.block')
  async releaseMaintenance(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'maintenance', id, propertyId);
    await s.releaseMaintenanceBlock(req.ctx, id);
    return { ok: true };
  }

  // Reservations

  /** A price set by hand for one booking is a pricing decision: only a role that may commit prices can make it. */
  private assertMaySetPrice(req: AuthedRequest, nightlyRates: ReadonlyArray<number | undefined>): void {
    if (nightlyRates.some((r) => r !== undefined) && !can(req.grant.role as Role, 'pricing.commit')) {
      throw new ForbiddenException('Only an owner or manager can set a booking’s price by hand');
    }
  }

  @Post('quotes')
  @Perm('reservation.create')
  quote(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = c.quoteSchema.parse(body);
    this.assertMaySetPrice(req, [input.nightlyRateMinor]);
    return s.createQuote(req.ctx, { propertyId, ...input });
  }

  @Get('reservations')
  @Perm('reservation.read')
  reservations(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query() q: Record<string, string>) {
    return s.listReservations(req.ctx, { propertyId, search: q.search || undefined, status: q.status || undefined, from: q.from, to: q.to, limit: q.limit ? Number(q.limit) : undefined, offset: q.offset ? Number(q.offset) : undefined });
  }

  @Post('reservations')
  @Perm('reservation.create')
  createReservation(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = c.createReservationSchema.parse(body);
    this.assertMaySetPrice(req, input.items.map((i) => i.nightlyRateMinor));
    return s.createReservation(req.ctx, { propertyId, ...input });
  }

  @Get('reservations/:id')
  @Perm('reservation.read')
  async reservation(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'reservation', id, propertyId);
    return s.getReservation(req.ctx, id);
  }

  @Get('reservations/:id/checkout-preview')
  @Perm('reservation.check_out')
  async checkoutPreview(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Query('departure') departure?: string) {
    await s.assertInProperty(req.ctx, 'reservation', id, propertyId);
    return s.checkoutPreview(req.ctx, id, departure);
  }

  @Post('reservations/:id/check-in')
  @Perm('reservation.check_in')
  async checkIn(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'reservation', id, propertyId);
    const input = c.checkInSchema.parse(body);
    return s.checkIn(req.ctx, { reservationId: id, ...input, canOverride: can(req.grant.role as Role, 'reservation.check_in_override') });
  }

  @Post('reservations/:id/check-out')
  @Perm('reservation.check_out')
  async checkOut(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'reservation', id, propertyId);
    return s.checkOut(req.ctx, { reservationId: id, ...c.checkOutSchema.parse(body) });
  }

  @Post('reservations/:id/cancel')
  @Perm('reservation.cancel')
  async cancel(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'reservation', id, propertyId);
    return s.cancelReservation(req.ctx, { reservationId: id, ...c.cancelSchema.parse(body) });
  }

  @Post('reservations/:id/confirm')
  @Perm('reservation.update')
  async confirm(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: { expectedVersion: number }) {
    await s.assertInProperty(req.ctx, 'reservation', id, propertyId);
    return s.confirmHeldReservation(req.ctx, { reservationId: id, expectedVersion: Number(body.expectedVersion) });
  }

  @Post('items/:id/move')
  @Perm('reservation.move')
  async move(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'item', id, propertyId);
    return s.moveItem(req.ctx, { itemId: id, ...c.moveItemSchema.parse(body) });
  }

  // Folios and money

  @Get('folios/:id')
  @Perm('folio.read')
  async folio(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'folio', id, propertyId);
    return s.getFolio(req.ctx, id);
  }

  @Post('folios/:id/payments')
  @Perm('payment.collect')
  async pay(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'folio', id, propertyId);
    return s.collectPayment(req.ctx, { folioId: id, ...c.collectPaymentSchema.parse(body) });
  }

  @Post('folios/:id/addons')
  @Perm('folio.charge')
  async addon(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'folio', id, propertyId);
    return s.postAddon(req.ctx, { folioId: id, ...c.addonSchema.parse(body) });
  }

  @Post('payments/:id/refunds')
  @Perm('payment.refund')
  async refund(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'payment', id, propertyId);
    return s.requestRefund(req.ctx, { paymentId: id, ...c.refundSchema.parse(body) });
  }

  @Post('refunds/:id/decision')
  @Perm('payment.refund')
  async refundDecision(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'refund', id, propertyId);
    const input = c.refundDecisionSchema.parse(body);
    if (input.outcome === 'completed') await s.completeRefund(req.ctx, { refundId: id, providerRef: input.providerRef });
    else await s.failRefund(req.ctx, { refundId: id, error: input.error ?? 'Marked failed' });
    return { ok: true };
  }

  @Post('charges/:id/reverse')
  @Perm('folio.charge_adjust')
  async reverseCharge(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'charge', id, propertyId);
    await s.reverseCharge(req.ctx, { chargeId: id, ...c.chargeReverseSchema.parse(body) });
    return { ok: true };
  }

  @Post('charges/:id/adjust')
  @Perm('folio.charge_adjust')
  async adjustCharge(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'charge', id, propertyId);
    await s.adjustCharge(req.ctx, { chargeId: id, ...c.chargeAdjustSchema.parse(body) });
    return { ok: true };
  }

  @Post('items/:id/nightly-rate')
  @Perm('folio.charge_adjust')
  async correctNightlyRate(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'item', id, propertyId);
    await s.correctNightlyRate(req.ctx, { itemId: id, ...c.nightlyRateSchema.parse(body) });
    return { ok: true };
  }

  @Get('invoices/:id/pdf')
  @Perm('folio.read')
  async invoicePdf(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Res() res: Response) {
    await s.assertInProperty(req.ctx, 'invoice', id, propertyId);
    const { filename, pdf } = await s.getInvoicePdf(req.ctx, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  }

  @Post('invoices/:id/credit-notes')
  @Perm('folio.charge_adjust')
  async creditNote(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'invoice', id, propertyId);
    return s.issueCreditNote(req.ctx, { invoiceId: id, ...c.creditNoteSchema.parse(body) });
  }

  @Get('cash-desk')
  @Perm('shift.manage')
  cashDesk(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.getCashDesk(req.ctx, propertyId);
  }

  @Post('shifts')
  @Perm('shift.manage')
  openShift(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.openShift(req.ctx, { propertyId, ...c.openShiftSchema.parse(body) });
  }

  @Post('shifts/:id/drops')
  @Perm('shift.manage')
  async drop(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'shift', id, propertyId);
    const input = c.cashDropSchema.parse(body);
    const reviewer = can(req.grant.role as Role, 'shift.review');
    if (input.kind === 'payout' && !reviewer) throw new ForbiddenException('A manager records cash paid out of the drawer');
    await s.recordCashDrop(req.ctx, { shiftId: id, ...input, canManageOthers: reviewer });
    return { ok: true };
  }

  @Post('shifts/:id/close')
  @Perm('shift.manage')
  async closeShift(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'shift', id, propertyId);
    return s.closeShift(req.ctx, { shiftId: id, ...c.closeShiftSchema.parse(body), canManageOthers: can(req.grant.role as Role, 'shift.review') });
  }

  @Post('shifts/:id/review')
  @Perm('shift.review')
  async reviewShift(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'shift', id, propertyId);
    return s.reviewShift(req.ctx, { shiftId: id, ...c.reviewShiftSchema.parse(body) });
  }

  @Get('balances')
  @Perm('folio.read')
  balances(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.guestBalances(req.ctx, propertyId);
  }

  @Get('expenses')
  @Perm('expense.create')
  expenses(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listExpenses(req.ctx, propertyId);
  }

  @Post('expenses')
  @Perm('expense.create')
  createExpense(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.createExpense(req.ctx, { propertyId, ...c.expenseSchema.parse(body) });
  }

  @Post('expenses/:id/decision')
  @Perm('expense.approve')
  async decideExpense(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'expense', id, propertyId);
    await s.decideExpense(req.ctx, { expenseId: id, ...c.expenseDecisionSchema.parse(body) });
    return { ok: true };
  }

  @Get('ledger/trial-balance')
  @Perm('ledger.read')
  trialBalance(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('through') through?: string) {
    return s.trialBalance(req.ctx, propertyId, through);
  }

  // Day close

  @Get('day-close')
  @Perm('day_close.read')
  async closeOverview(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return { businessDate: req.grant.businessDate, checks: await s.getCloseChecks(req.ctx, propertyId), runs: await s.listCloseRuns(req.ctx, propertyId) };
  }

  @Post('day-close')
  @Perm('day_close.run')
  runClose(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    // The role decides who may waive a failed check: the owner only.
    return s.runDayClose(req.ctx, { propertyId, ...c.dayCloseSchema.parse(body), actorRole: req.grant.role as Role });
  }

  @Get('day-close-waivers')
  @Perm('report.read')
  waivers(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.getWaiverSummary(req.ctx, propertyId);
  }

  @Get('day-close/:date')
  @Perm('day_close.read')
  snapshot(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('date') date: string) {
    return s.getCloseSnapshot(req.ctx, propertyId, requireDate(date, 'date'));
  }

  // Reports

  @Get('reports/sales')
  @Perm('report.read')
  sales(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    return s.salesReport(req.ctx, { propertyId, from: requireDate(from, 'from'), to: requireDate(to, 'to') });
  }

  /** Finance export comes from authoritative records, not browser-computed chart values. */
  @Get('reports/sales.csv')
  @Perm('report.read')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async salesCsv(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    const r = await s.salesReport(req.ctx, { propertyId, from: requireDate(from, 'from'), to: requireDate(to, 'to') });
    const money = (m: number | null) => (m === null ? 'N/A' : formatMoney(m, r.currency));
    const pct = (bp: number | null) => (bp === null ? 'N/A' : `${(bp / 100).toFixed(2)}%`);
    const rows: Array<[string, string, string]> = [
      ['Period', `${r.from} to ${r.to} (end exclusive)`, ''],
      ['Timezone', r.timezone, ''],
      ['Generated at', r.generatedAt.toISOString(), ''],
      ['Booked revenue (net)', money(r.bookedRevenueNetMinor), r.definitions.bookedRevenue],
      ['Recognized room revenue (net)', money(r.recognizedRoomRevenueNetMinor), r.definitions.recognizedRevenue],
      ['Recognized add-on revenue (net)', money(r.recognizedAddonRevenueNetMinor), ''],
      ['Recognized policy revenue (net)', money(r.recognizedPolicyRevenueNetMinor), ''],
      ['Tax on charges', money(r.taxCollectedMinor), ''],
      ['Collections (net of refunds)', money(r.collectionsNetMinor), r.definitions.collections],
      ['Available room nights', String(r.availableRoomNights), r.definitions.availableRoomNights],
      ['Occupied room nights', String(r.occupiedRoomNights), r.definitions.occupiedRoomNights],
      ['Occupancy', pct(r.occupancyBp), r.definitions.occupancy],
      ['ADR', money(r.adrMinor), r.definitions.adr],
      ['RevPAR', money(r.revparMinor), r.definitions.revpar],
      ['Cancellation rate', pct(r.cancellationRateBp), ''],
      ['No-show rate', pct(r.noShowRateBp), ''],
      ['Expenses', money(r.expensesMinor), r.definitions.expenses],
      ['of which channel commissions', money(r.commissionsMinor), ''],
      ['Operational profit', money(r.operationalProfitMinor), r.profitCoverageNote],
      ['Receivable outstanding', money(r.receivableOutstandingMinor), ''],
      ['Payable outstanding', money(r.payableOutstandingMinor), ''],
      ['OTA impressions', 'Unavailable', 'Not supplied by the channel. Missing data is not zero.'],
    ];
    const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
    return ['Metric,Value,Definition', ...rows.map((row) => row.map(esc).join(','))].join('\n');
  }

  @Get('audit')
  @Perm('report.read')
  audit(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('entityType') entityType?: string, @Query('entityId') entityId?: string) {
    return s.listAudit(req.ctx, { propertyId, entityType, entityId });
  }

  // Housekeeping

  @Get('tasks')
  @Perm('housekeeping.read')
  tasks(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('includeDone') includeDone?: string) {
    return s.listTasks(req.ctx, { propertyId, includeDone: includeDone === 'true' });
  }

  @Post('tasks')
  @Perm('housekeeping.request')
  async createTask(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = c.taskCreateSchema.parse(body);
    await s.assertInProperty(req.ctx, 'room', input.roomId, propertyId);
    return s.createTask(req.ctx, { propertyId, ...input });
  }

  @Post('tasks/:id/assign')
  @Perm('housekeeping.assign')
  async assignTask(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'task', id, propertyId);
    return s.assignTask(req.ctx, { taskId: id, ...c.taskAssignSchema.parse(body) });
  }

  @Post('tasks/:id/transition')
  @Perm('housekeeping.transition')
  async transitionTask(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'task', id, propertyId);
    return s.transitionTask(req.ctx, { taskId: id, ...c.taskTransitionSchema.parse(body), canInspect: can(req.grant.role as Role, 'housekeeping.inspect') });
  }

  @Post('tasks/:id/acknowledge')
  @Perm('housekeeping.transition')
  async acknowledgeTask(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'task', id, propertyId);
    return s.acknowledgeTask(req.ctx, { taskId: id });
  }

  @Get('notifications')
  @Perm('housekeeping.read')
  notifications(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listNotifications(req.ctx, { propertyId });
  }

  // Exceptions

  @Get('exceptions')
  @Perm('reservation.read')
  exceptions(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('status') status?: 'open' | 'resolved') {
    return s.listExceptions(req.ctx, { propertyId, status });
  }

  @Post('exceptions/:id/resolve')
  @Perm('exception.resolve')
  async resolveException(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'exception', id, propertyId);
    await s.resolveException(req.ctx, { exceptionId: id, ...c.exceptionResolveSchema.parse(body) });
    return { ok: true };
  }

  // Pricing

  @Get('rates')
  @Perm('pricing.read')
  rates(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    return s.getRateGrid(req.ctx, { propertyId, from: requireDate(from, 'from'), to: requireDate(to, 'to') });
  }

  @Post('rates/:id')
  @Perm('pricing.commit')
  async setRate(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'rate_day', id, propertyId);
    return s.setRateCell(req.ctx, { rateDayId: id, ...c.rateCellSchema.parse(body) });
  }

  @Post('rates/:id/lock')
  @Perm('pricing.commit')
  async lockRate(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'rate_day', id, propertyId);
    await s.lockRateCell(req.ctx, { rateDayId: id, ...c.rateLockSchema.parse(body) });
    return { ok: true };
  }

  @Post('guardrails')
  @Perm('pricing.commit')
  guardrail(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.setGuardrail(req.ctx, { propertyId, ...c.guardrailSchema.parse(body) }).then(() => ({ ok: true }));
  }

  @Post('pricing/preview')
  @Perm('pricing.commit')
  preview(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.previewBulkRates(req.ctx, { propertyId, ...c.bulkPreviewSchema.parse(body) });
  }

  @Post('pricing/batches/:id/commit')
  @Perm('pricing.commit')
  async commit(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'batch', id, propertyId);
    return s.commitBulkRates(req.ctx, { batchId: id, ...c.bulkCommitSchema.parse(body) });
  }

  @Post('pricing/batches/:id/rollback')
  @Perm('pricing.commit')
  async rollback(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'batch', id, propertyId);
    return s.rollbackBulkRates(req.ctx, { batchId: id, ...c.bulkCommitSchema.parse(body) });
  }

  @Post('pricing/rule-sets')
  @Perm('pricing.commit')
  ruleSet(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.saveRuleSet(req.ctx, { propertyId, config: c.ruleSetSchema.parse(body) });
  }

  @Post('pricing/recommendations/generate')
  @Perm('pricing.commit')
  async generate(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return { created: await s.generateRecommendations(req.ctx, { propertyId, ...c.recommendationGenerateSchema.parse(body) }) };
  }

  @Get('pricing/recommendations')
  @Perm('pricing.read')
  recommendations(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listRecommendations(req.ctx, { propertyId, status: 'pending' });
  }

  @Post('pricing/recommendations/approve')
  @Perm('pricing.commit')
  approve(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.approveRecommendations(req.ctx, { propertyId, ...c.recommendationApproveSchema.parse(body) });
  }

  @Get('pricing/events')
  @Perm('pricing.read')
  events(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listEventEntries(req.ctx, propertyId);
  }

  // Channels

  @Get('channels')
  @Perm('distribution.read')
  async channels(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return { connections: await s.getConnectionHealth(req.ctx, propertyId), publications: await s.listPublications(req.ctx, { propertyId, limit: 50 }) };
  }

  @Post('publications/:id/retry')
  @Perm('distribution.manage')
  async retry(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'publication', id, propertyId);
    await s.retryPublication(req.ctx, id);
    return { ok: true };
  }

  @Post('channels/:id/activate')
  @Perm('distribution.manage')
  async activate(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'connection', id, propertyId);
    await s.activateConnection(req.ctx, id);
    return { ok: true };
  }

  @Post('channels/:id/pause')
  @Perm('distribution.manage')
  async pause(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'connection', id, propertyId);
    await s.pauseConnection(req.ctx, id);
    return { ok: true };
  }

  // Group blocks

  @Get('groups')
  @Perm('group.read')
  groups(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listGroups(req.ctx, { propertyId });
  }

  @Post('groups')
  @Perm('group.manage')
  createGroup(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.createGroupBlock(req.ctx, { propertyId, ...c.groupBlockSchema.parse(body) });
  }

  @Post('groups/:id/pickup')
  @Perm('group.pickup')
  async pickup(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'group', id, propertyId);
    return s.pickupGroupRoom(req.ctx, { blockId: id, ...c.groupPickupSchema.parse(body) });
  }

  @Post('groups/:id/release')
  @Perm('group.manage')
  async releaseGroup(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'group', id, propertyId);
    await s.releaseUnpicked(req.ctx, { blockId: id, ...c.groupReleaseSchema.parse(body) });
    return { ok: true };
  }

  // Attendance. Self-service routes take the person from the session, never from the request.

  @Get('attendance/me')
  @Perm('attendance.self')
  myAttendance(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.myAttendance(req.ctx, { propertyId, membershipId: req.session.membershipId });
  }

  @Post('attendance/punch')
  @Perm('attendance.self')
  punch(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.recordPunch(req.ctx, { propertyId, membershipId: req.session.membershipId, source: 'self', ...c.punchSchema.parse(body) });
  }

  @Post('attendance/corrections')
  @Perm('attendance.self')
  requestCorrection(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    const { membershipId, correctedAt, ...input } = c.correctionSchema.parse(body);
    if (membershipId && membershipId !== req.session.membershipId && !can(req.grant.role as Role, 'attendance.manage')) throw new ForbiddenException('You can only request corrections to your own attendance');
    return s.requestCorrection(req.ctx, { propertyId, membershipId: membershipId ?? req.session.membershipId, correctedAt: new Date(correctedAt), ...input });
  }

  @Get('attendance/corrections')
  @Perm('attendance.manage')
  corrections(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listPendingCorrections(req.ctx, propertyId);
  }

  @Post('attendance/corrections/:id/decision')
  @Perm('attendance.manage')
  async decideCorrection(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'correction', id, propertyId);
    await s.decideCorrection(req.ctx, { correctionId: id, ...c.correctionDecisionSchema.parse(body) });
    return { ok: true };
  }

  @Post('attendance/shifts')
  @Perm('attendance.manage')
  scheduleShift(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.scheduleShift(req.ctx, { propertyId, ...c.staffShiftSchema.parse(body) });
  }

  @Get('attendance/sheet')
  @Perm('attendance.read')
  attendanceSheet(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    return s.attendanceSheet(req.ctx, { propertyId, from: requireDate(from, 'from'), to: requireDate(to, 'to') });
  }

  @Get('attendance/sheet.csv')
  @Perm('attendance.read')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  attendanceCsv(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string) {
    return s.exportAttendanceCsv(req.ctx, { propertyId, from: requireDate(from, 'from'), to: requireDate(to, 'to') });
  }

  // Stock

  @Get('stock')
  @Perm('stock.read')
  stock(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.stockBalances(req.ctx, propertyId);
  }

  @Post('stock/items')
  @Perm('stock.manage')
  addStockItem(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.addStockItem(req.ctx, { propertyId, ...c.stockItemSchema.parse(body) });
  }

  @Get('stock/items/:id/history')
  @Perm('stock.read')
  async stockHistory(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'stock_item', id, propertyId);
    return s.stockHistory(req.ctx, id);
  }

  @Post('stock/items/:id/movements')
  @Perm('stock.move')
  async stockMovement(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'stock_item', id, propertyId);
    return s.recordStockMovement(req.ctx, { itemId: id, ...c.stockMovementSchema.parse(body) });
  }

  @Post('stock/movements/:id/reverse')
  @Perm('stock.manage')
  async reverseStock(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'stock_movement', id, propertyId);
    return s.reverseStockMovement(req.ctx, { movementId: id, ...c.stockReverseSchema.parse(body) });
  }

  // Purchasing

  @Get('suppliers')
  @Perm('purchase.read')
  suppliers(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listSuppliers(req.ctx, propertyId);
  }

  @Post('suppliers')
  @Perm('purchase.create')
  addSupplier(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.addSupplier(req.ctx, { propertyId, ...c.supplierSchema.parse(body) });
  }

  @Get('purchase-orders')
  @Perm('purchase.read')
  purchaseOrders(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listPurchaseOrders(req.ctx, propertyId);
  }

  @Post('purchase-orders')
  @Perm('purchase.create')
  createPurchaseOrder(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.createPurchaseOrder(req.ctx, { propertyId, ...c.purchaseOrderSchema.parse(body) });
  }

  @Post('purchase-orders/:id/decision')
  @Perm('purchase.approve')
  async decidePurchaseOrder(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'purchase_order', id, propertyId);
    await s.decidePurchaseOrder(req.ctx, { orderId: id, ...c.purchaseDecisionSchema.parse(body) });
    return { ok: true };
  }

  @Post('purchase-orders/:id/receipts')
  @Perm('purchase.receive')
  async receiveGoods(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'purchase_order', id, propertyId);
    return s.receiveGoods(req.ctx, { orderId: id, ...c.goodsReceiptSchema.parse(body) });
  }

  @Get('purchase-exceptions')
  @Perm('purchase.read')
  purchaseExceptions(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listPurchasingExceptions(req.ctx, propertyId);
  }

  // Bills and settlements

  @Get('payables')
  @Perm('bill.read')
  payables(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.payablesAging(req.ctx, propertyId);
  }

  @Post('bills')
  @Perm('bill.manage')
  recordBill(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.recordBill(req.ctx, { propertyId, ...c.billSchema.parse(body) });
  }

  @Post('bills/:id/payments')
  @Perm('bill.pay')
  async payBill(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'bill', id, propertyId);
    return s.payBill(req.ctx, { billId: id, ...c.billPaymentSchema.parse(body) });
  }

  @Get('settlements')
  @Perm('settlement.manage')
  settlements(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listSettlements(req.ctx, propertyId);
  }

  @Get('settlements/open-receivables')
  @Perm('settlement.manage')
  openReceivables(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('payerType') payerType: string) {
    return s.openReceivables(req.ctx, { propertyId, payerType: c.settlementSchema.shape.payerType.parse(payerType) });
  }

  @Post('settlements')
  @Perm('settlement.manage')
  recordSettlement(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.recordSettlement(req.ctx, { propertyId, ...c.settlementSchema.parse(body) });
  }

  // Linked rooms

  @Get('linked-rooms')
  @Perm('inventory.read')
  async linkedRooms(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return { enabled: await s.isLinkedInventoryEnabled(req.ctx, propertyId), products: await s.listLinkedProducts(req.ctx, propertyId), entireOnly: await s.listEntireOnly(req.ctx, propertyId) };
  }

  @Post('linked-rooms/enabled')
  @Perm('inventory.configure')
  async setLinkedEnabled(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    await s.setLinkedInventoryEnabled(req.ctx, { propertyId, ...c.linkedEnabledSchema.parse(body) });
    return { ok: true };
  }

  @Post('linked-rooms/products')
  @Perm('inventory.configure')
  async addLinkedProduct(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return { id: await s.addLinkedProduct(req.ctx, { propertyId, ...c.linkedProductSchema.parse(body) }) };
  }

  @Post('linked-rooms/products/:id/retire')
  @Perm('inventory.configure')
  async retireLinkedProduct(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'product', id, propertyId);
    await s.deactivateLinkedProduct(req.ctx, { productId: id });
    return { ok: true };
  }

  @Post('linked-rooms/entire-only')
  @Perm('inventory.configure')
  setEntireOnly(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.setEntireOnly(req.ctx, { propertyId, ...c.entireOnlySchema.parse(body) });
  }

  @Post('linked-rooms/entire-only/:id/remove')
  @Perm('inventory.configure')
  async removeEntireOnly(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'restriction', id, propertyId);
    await s.removeEntireOnly(req.ctx, { restrictionId: id, ...c.entireOnlyRemoveSchema.parse(body) });
    return { ok: true };
  }

  // Imports

  @Get('imports')
  @Perm('import.manage')
  imports(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.listImports(req.ctx, propertyId);
  }

  @Post('imports/preview')
  @Perm('import.manage')
  previewImport(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Body() body: unknown) {
    return s.previewImport(req.ctx, { propertyId, ...c.importPreviewSchema.parse(body) });
  }

  @Get('imports/:id')
  @Perm('import.manage')
  async getImport(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string) {
    await s.assertInProperty(req.ctx, 'import', id, propertyId);
    return s.getImport(req.ctx, id);
  }

  @Post('imports/:id/commit')
  @Perm('import.manage')
  async commitImport(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'import', id, propertyId);
    return s.commitImport(req.ctx, { batchId: id, ...c.importCommitSchema.parse(body) });
  }

  // Website

  @Get('website')
  @Perm('website.read')
  website(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string) {
    return s.getSite(req.ctx, propertyId);
  }

  @Get('website/funnel')
  @Perm('website.read')
  async funnel(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Query('from') from: string, @Query('to') to: string, @Query('source') source?: string, @Query('excludeSource') excludeSource?: string) {
    if ([source, excludeSource].some((value) => value && !/^[a-z0-9_-]{1,120}$/.test(value))) throw new BadRequestException('Invalid website source');
    if (source && excludeSource) throw new BadRequestException('Choose one website source filter');
    const found = await s.getSite(req.ctx, propertyId);
    return found ? s.webFunnel(req.ctx, { siteId: found.site.id, from: requireDate(from, 'from'), to: requireDate(to, 'to'), source, excludeSource }) : null;
  }

  @Post('website/:id/versions')
  @Perm('website.manage')
  async saveVersion(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'site', id, propertyId);
    return s.saveSiteVersion(req.ctx, { siteId: id, content: c.siteContentSchema.parse(body) });
  }

  @Post('website/:id/publish')
  @Perm('website.manage')
  async publish(@Req() req: AuthedRequest, @Param('propertyId') propertyId: string, @Param('id', IdPipe) id: string, @Body() body: unknown) {
    await s.assertInProperty(req.ctx, 'site', id, propertyId);
    await s.publishSite(req.ctx, { siteId: id, ...c.sitePublishSchema.parse(body) });
    return { ok: true };
  }
}
