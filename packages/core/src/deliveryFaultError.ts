/**
 * A finished plan's delivery that could not reach its remote or its forge: no token, an unknown
 * remote, a refused push, a forge that answered with an error. Its message is the cause a person
 * reads, naming the step and what to do, and holds no token and no remote URL. The run settles
 * stopped with that cause, never failed: an automatic repair cannot fix a network, a permission
 * or a reviewer.
 */
export class DeliveryFaultError extends Error {}
