"""Reads a one-line part straight from a vector PDF: no picture is recognised, so nothing is guessed from pixels.

read.read(pdf) gives a model.Score; mxl.Writer writes it as MusicXML, boxes.measure_map gives the bar boxes. Nothing is
imported here: whoever only looks at the package (test discovery, say) needs none of what the modules need.
"""
