#!/bin/bash
# Stands in for the list that a Wayland desktop shows when a program wants to see the screen, and for the person in front of
# it: it notes that it was asked, and chooses what stands in the file `ZK_CHOICE`. Without a choice nothing is shared.
echo asked >> "$ZK_CHOICE.asked"
cat "$ZK_CHOICE"
