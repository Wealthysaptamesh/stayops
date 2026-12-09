/**
 * Whether the booking site may offer online payment. Only a live gateway takes real money. The payment simulator is a
 * development tool: a development build may use it, clearly labelled, but no production build ever offers it. Without
 * online payment the guest reserves by contacting the hotel and pays on arrival, and nothing says otherwise.
 */
export type OnlinePayment = 'live' | 'simulated' | 'unavailable';

export function canPayOnline(mode: OnlinePayment | undefined, productionBuild: boolean): boolean {
  return mode === 'live' || (mode === 'simulated' && !productionBuild);
}

export interface ReserveRequest {
  hotelName: string;
  roomName: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
}

/** The message a guest sends to reserve: the stay, ready to send by email. */
export function reserveMessage(r: ReserveRequest): { subject: string; body: string } {
  const guests = `${r.adults} adult${r.adults === 1 ? '' : 's'}${r.children ? `, ${r.children} child${r.children === 1 ? '' : 'ren'}` : ''}`;
  return {
    subject: `Reservation request: ${r.roomName}, ${r.checkIn} to ${r.checkOut}`,
    body: `Hello ${r.hotelName},\n\nI would like to reserve ${r.roomName} from ${r.checkIn} to ${r.checkOut} for ${guests}, and pay at the hotel.\n\nName:\nPhone:\n`,
  };
}

export function mailtoHref(email: string, r: ReserveRequest): string {
  const { subject, body } = reserveMessage(r);
  return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export function telHref(phone: string): string {
  return `tel:${phone.replace(/[^\d+]/g, '')}`;
}
