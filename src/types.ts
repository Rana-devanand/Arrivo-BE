export type JourneyStatus = 'active' | 'overdue' | 'completed' | 'cancelled';
export type ContactStatus = 'invited' | 'accepted' | 'declined' | 'removed';
export type TravelMode = 'walk' | 'bike' | 'car' | 'transit' | 'train' | 'metro';

/** One leg of a planned trip, without its polyline (that is stored once for the whole trip). */
export interface PlannedStep {
  kind: string;
  label: string;
  distanceMeters: number;
  durationSeconds: number;
  from?: string;
  to?: string;
}

export interface AuthUser {
  id: string;
  email: string | null;
  /** True only when the provider confirmed the address (Google does). */
  emailVerified: boolean;
  displayName: string | null;
}

/** The three ways to pay for Arrivo Plus. */
/** Ways of paying: three for Arrivo Plus, one for Arrivo Plus Family (yearly only). */
export type PlanKey = 'monthly' | 'sixMonths' | 'yearly' | 'familyYearly';

export type FamilyMemberStatus = 'invited' | 'accepted' | 'declined' | 'cancelled';

/** Someone the owner of Arrivo Plus Family shares the plan with (2 at most). */
export interface FamilyMember {
  id: string;
  ownerId: string;
  /** Lower case. The invitation is for whoever signs in with this address. */
  email: string;
  memberUserId: string | null;
  status: FamilyMemberStatus;
  createdAt: string;
  acceptedAt: string | null;
}

export type SubscriptionStatus = 'active' | 'past_due' | 'on_hold' | 'cancelled' | 'expired' | 'failed';

/** Dodo Payments in test mode (no real money) or live. */
export type PaymentMode = 'test' | 'live';

/** The one row of `system_setting`. */
export interface SystemSetting {
  /** True: new payments use real money. False: Dodo test mode. */
  livePayments: boolean;
  updatedAt: string;
  /** The admin who changed it. Null when it was changed by hand in Supabase, or never. */
  updatedBy: string | null;
}

/** What we know about someone's paid plan. No subscription means Arrivo Free. */
export interface Subscription {
  userId: string;
  status: SubscriptionStatus;
  intervalMonths: 1 | 6 | 12 | null;
  dodoSubscriptionId: string | null;
  dodoCustomerId: string | null;
  /** When the paid time ends (the next billing date). */
  currentPeriodEnd: string | null;
  /** Time of the newest webhook applied. */
  lastEventAt: string;
  /** Which product was bought; `familyYearly` is Arrivo Plus Family. Null when not known. */
  planKey?: PlanKey | null;
  /** The Dodo mode it was bought in. Null for rows from before this was saved. */
  paymentMode?: PaymentMode | null;
}

/** A short-lived pass from the app to the website, naming who is paying. Only its hash is stored. */
export interface BillingTicket {
  tokenHash: string;
  userId: string;
  email: string;
  planKey: PlanKey;
  expiresAt: string;
}

/** A discount offer an admin made. Shown while live, and passed to the checkout as a discount code. */
export interface Coupon {
  id: string;
  /** What people tap or type: 3 to 16 capital letters and digits. */
  code: string;
  /** The name on the offer card, such as "Launch offer". */
  title: string;
  /** 1 to 90, taken off the first payment only. */
  percentOff: number;
  startsAt: string;
  endsAt: string;
  /** The matching discount in Dodo Payments, which is what really takes the money off. */
  dodoDiscountId: string | null;
  /** False once an admin ended it early. */
  active: boolean;
  /** The Dodo mode the discount exists in. Null for offers from before this was saved. */
  paymentMode?: PaymentMode | null;
  createdAt: string;
}

/** A Family household: a name and some of the owner's contacts. */
export interface Household {
  name: string;
  contactIds: string[];
  updatedAt: string;
}

/** Set by a person in the SQL editor, never through the API. */
export type UserRole = 'USER' | 'ADMIN';

export interface Profile {
  id: string;
  displayName: string;
  phone: string | null;
  avatarUrl: string | null;
  /** ISO 3166-1 alpha-2, e.g. "IN". Null until the person picks one. */
  countryCode: string | null;
  role: UserRole;
  createdAt: string;
}

export interface JourneyCounts {
  total: number;
  active: number;
  overdue: number;
  completed: number;
  cancelled: number;
  lastStartedAt: string | null;
}

/**
 * A stored notification as the admin view reads it. Only the journey id and the
 * coarse place are taken from `data`: SOS coordinates and photo links stay out.
 */
export interface AdminNotificationRow {
  id: string;
  /** Who received it. */
  userId: string;
  type: string;
  title: string;
  body: string;
  journeyId: string | null;
  place: string | null;
  read: boolean;
  createdAt: string;
}

/** One row of the admin dashboard. */
/** An answer the person gave to a notification with buttons. [clientId] is made by the phone, so a repeat is saved once. */
export interface NewPushReply {
  clientId: string;
  kind: 'im_fine' | 'reply';
  replyText: string | null;
  title: string | null;
  answeredAt: string;
}

/** A phone registered for push, as the admin screen needs it. [pushToken] stays on the server: it is never sent to a browser. */
export interface AdminDevice {
  id: string;
  platform: 'ios' | 'android' | 'web';
  updatedAt: string;
  pushToken: string;
}

export interface AdminUser {
  id: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  avatarUrl: string | null;
  countryCode: string | null;
  role: UserRole;
  createdAt: string;
  deletionRequested: boolean;
  journeys: JourneyCounts;
}

export interface Contact {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  status: ContactStatus;
  /** Code the invited person enters to accept. Only the inviter sees it. */
  inviteCode: string | null;
  /** Profile photo of the person, once they have joined Arrivo and set one. */
  avatarUrl?: string | null;
  /** The contact agreed to journey updates on WhatsApp (FR-NOT-16). Their number itself is never sent to the app. */
  whatsappOptedIn?: boolean;
  createdAt: string;
}

export type NotificationType =
  | 'invitation'
  | 'invite_accepted'
  | 'invite_declined'
  | 'journey_started'
  | 'journey_arrived'
  | 'journey_cancelled'
  | 'journey_delayed'
  | 'journey_progress'
  /** No location reached the server for a while (FR-TRK-22). */
  | 'location_stale'
  | 'attachment'
  | 'sos'
  /** A safety timer ran out without "I'm safe": to the contacts, and to the person themself. */
  | 'timer_expired'
  /** The person said they are safe after their contacts were told. */
  | 'timer_safe'
  /** The traveller is asked whether they have eaten (long trips). */
  | 'meal_checkin'
  /** The traveller answered a meal question: tells their contacts. */
  | 'meal_answer'
  /** A well-known place the traveller is passing (FR-NOT-18). Only ever sent to the traveller. */
  | 'place_nearby'
  /** Sent to every admin when a person signs in for the very first time (FR-NOT-15). */
  | 'new_user';

export interface NewNotification {
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface AppNotification {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  data: Record<string, unknown>;
  read: boolean;
  createdAt: string;
}

export interface RecentPlace {
  id: string;
  googlePlaceId: string | null;
  name: string;
  address: string;
  lat: number;
  lng: number;
  useCount: number;
  lastUsedAt: string;
}

export type NewRecentPlace = Omit<RecentPlace, 'id' | 'useCount' | 'lastUsedAt'>;

export type SavedPlaceKind = 'home' | 'work' | 'other';

export interface SavedPlace {
  id: string;
  kind: SavedPlaceKind;
  label: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  googlePlaceId: string | null;
  createdAt: string;
}

export type NewSavedPlace = Omit<SavedPlace, 'id' | 'createdAt'>;

export interface Journey {
  id: string;
  destinationName: string;
  destinationLat: number | null;
  destinationLng: number | null;
  originName: string;
  mode: TravelMode;
  status: JourneyStatus;
  startedAt: string;
  expectedArrival: string;
  arrivedAt: string | null;
  endedAt: string | null;
  vehicle: string;
  note: string;
  lateCheckIn: boolean;
  graceMinutes: number;
  autoArrival: boolean;
  notifyOnStart: boolean;
  distanceKm: number;
  originLat: number | null;
  originLng: number | null;
  routePolyline: string | null;
  routeSteps: PlannedStep[] | null;
  vehicleImageUrl: string | null;
  /** A picture of the destination (Wikimedia), kept so "Repeat a trip" can show it for good. */
  destinationImageUrl: string | null;
  /** The destination's address as the person picked it, so its city, state and country can be read again. */
  destinationAddress: string | null;
  /** Private key for the background service. Only the owner ever receives it. */
  trackToken: string | null;
  /** Minutes between "on the way" updates to the contacts, or null for none. */
  updateIntervalMinutes: number | null;
  /** When the last update went out (the start time before the first one). */
  lastProgressAt: string | null;
  contactIds: string[];
  /** When contacts were last told the location stopped updating (FR-TRK-22). */
  staleAlertAt?: string | null;
  /** The new route after the traveller left the planned one, or null. Contacts see it; the detour check keeps using routePolyline. */
  liveRoutePolyline?: string | null;
  /** The traveller paused sharing: silence is expected, not a problem. */
  sharingPaused?: boolean;
  /** Ask the traveller about breakfast, lunch and dinner on a long trip, and tell their contacts the answer. */
  mealCheckins: boolean;
  /** Tell the traveller about well-known places they pass (FR-NOT-18). */
  placeAlerts: boolean;
  /** The phone's offset from UTC in minutes when the trip started, to know what time of day it is for them. */
  tzOffsetMinutes: number | null;
  /** The journey pass this journey was paid from, or null when it used the free allowance or unlimited access. */
  passId?: string | null;
}

/** A place the traveller was told about on a journey. */
export interface PlaceAlertRecord {
  placeKey: string;
  sentAt: string;
}

/** What a pass is: a pack from one of the two groups, or one journey bought on its own. */
export type PassKind = 'everyday' | 'frequent' | 'single';

/** Journeys someone paid for once (no renewal). They can be used until [expiresAt]. */
export interface JourneyPass {
  id: string;
  userId: string;
  kind: PassKind;
  /** How many months the pass can be used for. */
  months: number;
  /** How many journeys it holds. */
  journeys: number;
  /** What was paid, in US cents (tax inclusive), as Dodo reported it. */
  amountCents: number;
  /** Dodo's payment id: one payment makes one pass, however many times the webhook arrives. */
  paymentId: string;
  /** The Dodo mode it was paid in. Null for passes from before this was saved. */
  paymentMode?: PaymentMode | null;
  startsAt: string;
  expiresAt: string;
  createdAt: string;
}

export type Meal = 'breakfast' | 'lunch' | 'dinner';
export type MealAnswerKind = 'ate' | 'reply' | 'photo';

/** One "have you had lunch?" question to the traveller, and what they answered. One per meal per day. */
export interface MealCheckin {
  id: string;
  journeyId: string;
  ownerId: string;
  meal: Meal;
  /** The traveller's local date, "2026-12-06". */
  localDay: string;
  askedAt: string;
  answeredAt: string | null;
  answer: MealAnswerKind | null;
  replyText: string | null;
  photoUrl: string | null;
}

/** The traveller picks any interval between these (the app also offers presets). */
export const MIN_PROGRESS_MINUTES = 10;
export const MAX_PROGRESS_MINUTES = 12 * 60;

export interface NewJourney {
  destinationName: string;
  destinationLat: number | null;
  destinationLng: number | null;
  originName: string;
  mode: TravelMode;
  expectedArrival: string;
  vehicle: string;
  note: string;
  lateCheckIn: boolean;
  graceMinutes: number;
  autoArrival: boolean;
  notifyOnStart: boolean;
  distanceKm: number;
  originLat: number | null;
  originLng: number | null;
  routePolyline: string | null;
  routeSteps: PlannedStep[] | null;
  vehicleImageUrl: string | null;
  destinationImageUrl: string | null;
  destinationAddress: string | null;
  trackToken: string | null;
  updateIntervalMinutes: number | null;
  mealCheckins: boolean;
  placeAlerts: boolean;
  tzOffsetMinutes: number | null;
  contactIds: string[];
}

export interface LocationPoint {
  lat: number;
  lng: number;
  accuracy?: number | null;
  speed?: number | null;
  recordedAt: string;
}

export interface WatchLink {
  token: string;
  journeyId: string;
  ownerId: string;
  expiresAt: string;
  revokedAt: string | null;
}

/** "Tell my contacts if I do not check in by then." One per person. */
export interface SafetyTimer {
  ownerId: string;
  endsAt: string;
  /** When the contacts were told. Null while it runs. */
  alertedAt: string | null;
  /** Where the person was when they started it. */
  lat: number | null;
  lng: number | null;
  locatedAt: string | null;
}

export interface SosEvent {
  id: string;
  journeyId: string | null;
  createdAt: string;
}

/** A journey someone shared with you (you are one of their accepted contacts). */
export interface FollowedJourney {
  journeyId: string;
  travellerName: string;
  travellerAvatarUrl?: string | null;
  destinationName: string;
  status: JourneyStatus;
  expectedArrival: string;
  startedAt: string;
  vehicle: string;
  note: string;
  mode: TravelMode;
  destinationLat: number | null;
  destinationLng: number | null;
  routePolyline: string | null;
  routeSteps: PlannedStep[] | null;
  vehicleImageUrl: string | null;
  lastLocation: { lat: number; lng: number; recordedAt: string } | null;
}

export interface InviteInfo {
  contact: Contact;
  ownerId: string;
  /** Set once someone accepted or declined. */
  contactUserId: string | null;
}
