export type ShotMode = 'latest' | 'episode' | 'channel';
export const shotViews: Record<ShotMode, string>;
export interface GroupPhoto {
  id: string;
  createdAt: number;
  channelName?: string;
  channelId?: string;
  broadcastKey?: string;
  provider?: string;
  reference?: {externalId:string; provider?:string};
}
export function shotGroups<T extends GroupPhoto>(photos: T[], mode: ShotMode, names?: Record<string,string>):
  {key:string; title:string; detail:string; items:T[]; who:string; first:number; last:number}[];
