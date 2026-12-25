import gi; gi.require_version("Gtk","4.0")
from gi.repository import Gtk
a=Gtk.Application(application_id="local.other"); a.connect("activate",lambda a:(lambda w:(w.maximize(),w.present()))(Gtk.ApplicationWindow(application=a,title="other"))); a.run(None)
