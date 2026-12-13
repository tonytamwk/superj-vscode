package app;

import sj.util.ArrayList;
import lib.Util;

public class Main {
    public static void main(String[] args) {
        Point p = new Point(1, 2);
        Point q = new Point(3, 4);
        int d = p.dist2(q);
        Shape s = new Circle(2.0);
        System.out.println(Util.twice(d));
        System.out.println(s.area());
    }
}
