/**
 * The patron paintings (runmaestro.ai's audience) drawn on empty states
 * (`EmptyStateArt`), one per surface: the stage manager with the GO lamp for
 * Cue, the patron asleep while a little robot works his task list for Auto
 * Run, the captain with a spyglass for SSH remotes, and the detective for past
 * sessions. Group Chat's empty state is text only. The keyboard patron at her
 * little piano is not an empty state: she plays the Keyboard Mastery
 * celebration.
 */
import cue from '../assets/patrons/cue.webp';
import autorun from '../assets/patrons/autorun.webp';
import ssh from '../assets/patrons/ssh.webp';
import sessions from '../assets/patrons/sessions.webp';
import keyboard from '../assets/patrons/keyboard.webp';

export const PATRON_ART = { cue, autorun, ssh, sessions, keyboard } as const;
