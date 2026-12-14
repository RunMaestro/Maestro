/**
 * The patron paintings (runmaestro.ai's audience) drawn on empty states
 * (`EmptyStateArt`), one per surface: the stage manager with the GO lamp for
 * Cue, the patron asleep while a little robot works his task list for Auto
 * Run, three patrons whispering for Group Chat, the captain with a spyglass for
 * SSH remotes, and the detective for past sessions.
 */
import cue from '../assets/patrons/cue.webp';
import autorun from '../assets/patrons/autorun.webp';
import collab from '../assets/patrons/collab.webp';
import ssh from '../assets/patrons/ssh.webp';
import sessions from '../assets/patrons/sessions.webp';

export const PATRON_ART = { cue, autorun, collab, ssh, sessions } as const;
