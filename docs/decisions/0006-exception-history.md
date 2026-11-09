# 0006: An exception keeps its history, and the booking's current state is shown beside it

Status: proposed, 4 November 2026. Came out of the reservation-history stabilization. Awaiting the owner's review.

## Context

An exception is a record of something that went wrong at a point in time. The booking it concerns keeps changing afterwards: it can be cancelled, marked no-show, checked in or checked out. Two things had gone wrong:

- **Cancelling a booking closed every open case linked to it.** That included a channel message that had never been applied. A local cancellation does not apply that message, so the record of the disagreement with the channel left the open list.
- **An extra payment from a booked guest was renamed once the booking was cancelled.** The case kept only the booking's ID and read the booking's status afresh, so "Extra payment to refund" became a neutral "Payment to refund". The fact that the guest was booked and paid when the money arrived was hidden by the booking's later state. The Today board and the exceptions page had separate title tables and had drifted apart: a failed channel message read "Allocation decision needed" on one and "Channel message could not be applied" on the other.

## Decisions

**A case records what was true when it opened, in its own detail.** A kept payment stores the booking's code and its status at that moment (`bookedReservationStatus`), alongside the cause, amount and guest name. A reference to the booking is not the only record.

**The current state is read separately and shown beside the record.** `listExceptions` returns the linked reservation's status now (`reservationStatus`) and, for a kept payment, the booked reservation now (`bookedReservation`). Nothing writes the current state into the case.

**One function names every case: `describeException`.** Its title comes from the record, so it never changes when the booking does. Its `now` line says where the booking stands. The Today board and the exceptions page both use it, so they cannot disagree.

**Only room cases close when the booking is cancelled or given rooms.** These are oversale, fragmentation and amendment conflicts. Cancelling the stay releases its rooms, which is what those cases were about, and leaving them open would let "Assign a room now" claim rooms for a stay that no longer exists. They are closed with a recorded reason, never deleted, and keep their detail. A payment to refund and a failed channel message are not answered by anything that happens to the booking, so they stay open until a person resolves them.

## Consequences

A failed channel message on a booking that staff then cancel stays on the open list, marked "(now cancelled)", until someone resolves it. The day-close check counts it as a warning, not a blocker.

An extra payment keeps its title after the booking is cancelled, and the text no longer says the guest is booked. Cases recorded before this change have no `bookedReservationStatus`. They still read correctly, because a booking was only ever named on a case when it was live at the time.

Whether room cases should also stay open after a cancellation is the owner's decision. The current choice closes them with a reason, for the safety reason above.
