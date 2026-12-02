declare module "hebcal" {
  interface HDate {
    month: number;
    day: number;
    year: number;
    lat: number;
    long: number;
    il: boolean;
    greg(): Date;
  }

  interface HolidayEvent {
    date: HDate;
    desc: string[];
    USER_EVENT: boolean;
    LIGHT_CANDLES: boolean;
    YOM_TOV_ENDS: boolean;
    CHUL_ONLY: boolean;
    IL_ONLY: boolean;
    LIGHT_CANDLES_TZEIS: boolean;
  }

  interface GregYear {
    year: number;
    months: unknown[];
    hebyears: unknown[];
    holidays: Record<string, HolidayEvent[]>;
    length: number;
    il: boolean;
    lat: number;
    long: number;
  }

  export class GregYear {
    constructor(year: number);
    year: number;
    months: unknown[];
    hebyears: unknown[];
    holidays: Record<string, HolidayEvent[]>;
    length: number;
    il: boolean;
    lat: number;
    long: number;
  }
  export class HDate {
    constructor(day: number, month: string | number, year: number, il?: boolean);
    month: number;
    day: number;
    year: number;
    lat: number;
    long: number;
    il: boolean;
    greg(): Date;
  }
  export const Month: (year: number) => string;
}
