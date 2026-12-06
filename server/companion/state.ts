let companionConnected = false;

export function setCompanionConnectionFlag(connected: boolean): void {
  companionConnected = connected;
}

export function getCompanionConnectionFlag(): boolean {
  return companionConnected;
}
