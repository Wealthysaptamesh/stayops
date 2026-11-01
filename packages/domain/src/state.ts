export type ReservationStatus = 'held' | 'confirmed' | 'checked_in' | 'checked_out' | 'cancelled' | 'no_show';
export type HousekeepingStatus = 'dirty' | 'assigned' | 'cleaning' | 'clean' | 'inspected';
export type RoomCondition = 'dirty' | 'cleaning' | 'clean' | 'ready';
export type BookingSource = 'ota' | 'website' | 'walk_in' | 'phone' | 'whatsapp' | 'corporate' | 'agent' | 'other';
export type PayerType = 'guest' | 'company' | 'agent' | 'ota';
export type PaymentMethod = 'cash' | 'upi' | 'bank_transfer' | 'gateway' | 'card_terminal' | 'ota_collected' | 'company_credit';
export type ClaimOwnerType = 'reservation_item' | 'hold' | 'maintenance' | 'group_block';

const RESERVATION: Record<ReservationStatus, readonly ReservationStatus[]> = {
  held: ['confirmed', 'cancelled'],
  confirmed: ['checked_in', 'cancelled', 'no_show'],
  checked_in: ['checked_out'],
  checked_out: [],
  cancelled: [],
  no_show: [],
};

export function canTransitionReservation(from: ReservationStatus, to: ReservationStatus): boolean {
  return RESERVATION[from].includes(to);
}

const HOUSEKEEPING: Record<HousekeepingStatus, readonly HousekeepingStatus[]> = {
  dirty: ['assigned', 'cleaning'],
  assigned: ['assigned', 'cleaning', 'dirty'],
  cleaning: ['clean'],
  clean: ['inspected', 'cleaning'],
  inspected: [],
};

export function canTransitionHousekeeping(from: HousekeepingStatus, to: HousekeepingStatus): boolean {
  return HOUSEKEEPING[from].includes(to);
}

/** Room condition implied by task progress. When inspection is not required, clean means ready. */
export function conditionForTaskStatus(status: HousekeepingStatus, requiresInspection: boolean): RoomCondition {
  switch (status) {
    case 'dirty':
    case 'assigned':
      return 'dirty';
    case 'cleaning':
      return 'cleaning';
    case 'clean':
      return requiresInspection ? 'clean' : 'ready';
    case 'inspected':
      return 'ready';
  }
}
