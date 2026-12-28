/** Answer a blocked request with 403 and discard what the server writes to it afterwards. */
export function refuseResponse(response: object): void;
/** Answer a blocked upgrade on its socket with 403, and close it. */
export function refuseUpgrade(socket: object): void;
