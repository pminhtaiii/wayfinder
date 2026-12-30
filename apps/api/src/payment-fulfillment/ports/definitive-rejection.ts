/** A provider refusal specific to this dispatch. Timeouts and malformed responses never qualify. */
export class DefinitiveRejection extends Error {
  constructor(readonly purpose: 'ORDER_CREATE' | 'CAPTURE' | 'ORDER_CANCEL') {
    super('Provider rejected the operation');
  }
}
